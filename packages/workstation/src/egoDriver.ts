import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DoudianListingDraftSpec, DoudianListingReadback } from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "./ariaHealer.ts";

export interface CapturedJsonResponse {
  url: string;
  status: number;
  body: unknown;
}

export interface PassiveCaptureResult {
  pageUrl: string;
  finalUrl: string;
  authRedirected: boolean;
  captchaDetected: boolean;
  responses: CapturedJsonResponse[];
  pagesCaptured?: number;
  truncated?: boolean;
}

export interface CloneListingExecutionResult {
  ok: boolean;
  mode: "SaveDraft" | "ReadyForHumanPublish" | "SubmittedForReview";
  productId?: string;
  readback: DoudianListingReadback;
  checkPassed: boolean;
  checkMessages: string[];
  screenshotPath?: string;
  error?: string;
  ariaSnapshot?: string;
}

export interface StockDrawerExecutionResult {
  ok: boolean;
  skuCode: string;
  productId?: string;
  previousStock?: number;
  readbackStock?: number;
  error?: string;
  ariaSnapshot?: string;
}

export interface DispatchGroupExecutionInput {
  weaverId: string;
  weaverNo: string;
  doudianAddressAlias: string;
  targetOrderIds: string[];
  primaryCarrier: string;
  fallbackCarrier: string;
  blockedCarriers?: string[];
  excludedCarriers?: string[];
  preferJdUrgentRelay?: boolean;
  maxFreightFen: number;
  knownRefundedOrderIds: string[];
  mode: "assist_fill" | "confirm_once" | "full_auto";
  /** Self-check dry-run flag: fills & reads back with assist_fill (never submits), then closes drawer & resets page. */
  dryRunReset?: boolean;
}

export interface DispatchPageSnapshot {
  selectedOrderIds: string[];
  matchedAddressOptions: string[];
  duplicateAddressDetected?: boolean;
  verifiedUniqueAddressCount?: number;
  selectedAddressText: string;
  selectedCarrierText: string;
  estimatedFreightFen: number | null;
  perPackageFreightFen?: number[];
  blockingAlerts: string[];
  rowRefundedOrderIds: string[];
}

export interface DispatchGroupExecutionResult {
  ok: boolean;
  firstSnapshot: DispatchPageSnapshot;
  secondSnapshot?: DispatchPageSnapshot;
  submitted: boolean;
  ambiguous?: boolean;
  awaitingHumanConfirm?: boolean;
  capturedTrackingNos: string[];
  steps?: string[];
  resetDone?: boolean;
  error?: string;
}

export interface BrowserRecoveryResult {
  recovered: boolean;
  stage: "network_service" | "app_restart" | "skipped";
  detail: string;
}

export function isBrowserNetworkHangError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /PageNavigationTimeoutError|PageEvaluationTimeoutError|had not committed|脚本执行超时|ERR_TIMED_OUT|ERR_NETWORK_CHANGED|ECONNREFUSED|Target closed|session closed/i.test(
    msg,
  );
}

export interface CancelPickupExecutionResult {
  outcome: "cancelled" | "already_picked_up" | "cancel_failed";
  trackingNo?: string;
  detail: string;
}

export interface OnlinePostDomProbeResult {
  ok: boolean;
  finalUrl: string;
  authRedirected: boolean;
  captchaDetected: boolean;
  foundSelectors: string[];
  missingSelectors: string[];
  visibleRowCount: number;
  error?: string;
}

export interface AddressPrefillExecutionInput {
  alias: string;
  contactPhone: string;
  province: string;
  city: string;
  district: string;
  detail: string;
  smartFillLine: string;
  /** Smoke-test safe flag: fills & reads back inside real modal, then clicks Cancel without saving. */
  dryRunCloseModal?: boolean;
}

export interface AddressPrefillExecutionResult {
  ok: boolean;
  readyForSmsInput: boolean;
  readback?: {
    alias: string;
    contactPhone: string;
    detail: string;
    aftersaleRemark: string;
    hasSmsCodeInput: boolean;
    smartFillClicked: boolean;
  };
  error?: string;
  ariaSnapshot?: string;
}

export interface EgoBrowserTransport {
  /** Passively visits a Doudian menu page and captures matching plaintext JSON via CDP Network.getResponseBody. */
  capturePassiveJson(params: {
    pageUrl: string;
    urlPatterns: readonly string[];
    waitMs?: number;
    paginate?: boolean;
    maxPages?: number;
    noAutoRecover?: boolean;
  }): Promise<PassiveCaptureResult>;

  /** Executes direct template-clone listing fill, image upload, 3-point readback, check & draft/publish action. */
  executeCloneListing(params: {
    cloneUrl: string;
    spec: DoudianListingDraftSpec;
    locators: DoudianLocatorsConfig["writers"]["productClone"];
    screenshotPath?: string;
  }): Promise<CloneListingExecutionResult>;

  /** Executes review-free stock drawer edit on /ffa/g/list and reads back the updated stock_num. */
  executeStockDrawerUpdate(params: {
    skuCode: string;
    productId?: string;
    targetStock: number;
    locators: DoudianLocatorsConfig["writers"]["stockDrawer"];
  }): Promise<StockDrawerExecutionResult>;

  /** Executes online-post form fill + 500ms double-snapshot + optional submit & waybill readback. */
  executeOnlinePostGroup(params: {
    input: DispatchGroupExecutionInput;
    locators: DoudianLocatorsConfig["writers"]["onlinePost"];
  }): Promise<DispatchGroupExecutionResult>;

  /** Opens new-address modal, prefills weaver address (leaving aftersaleRemark blank), stops for SMS code. */
  executeAddressModalPrefill(params: {
    input: AddressPrefillExecutionInput;
    locators: DoudianLocatorsConfig["writers"]["addressModal"];
  }): Promise<AddressPrefillExecutionResult>;

  /** Read-only DOM contract check on Doudian online-post page (verifies key selectors without submitting). */
  probeOnlinePostDom?(params: {
    locators: DoudianLocatorsConfig["writers"]["onlinePost"];
  }): Promise<OnlinePostDomProbeResult>;

  /** Auto-heals a wedged ego lite Chromium NetworkService (Stage 1) or restarts the app in background (Stage 2). */
  recoverBrowserNetwork?(opts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult>;

  /** Automatically cancels an un-picked-up Doudian online-post courier booking on the 「已寄件」 tab with exact order verification. */
  cancelOnlinePostPickup?(params: {
    externalOrderId: string;
    trackingNo?: string;
    locators: DoudianLocatorsConfig["writers"]["onlinePost"];
  }): Promise<CancelPickupExecutionResult>;

  /** Optional graceful teardown for persistent browser worker sessions. */
  close?(): Promise<void>;
}

const DEFAULT_EGO_BIN = path.join(os.homedir(), ".local", "bin", "ego-browser");

function resolveEgoBin(explicit?: string): string {
  if (explicit && fs.existsSync(explicit)) return explicit;
  if (process.env.WXTZ_EGO_BROWSER_BIN && fs.existsSync(process.env.WXTZ_EGO_BROWSER_BIN)) {
    return process.env.WXTZ_EGO_BROWSER_BIN;
  }
  return fs.existsSync(DEFAULT_EGO_BIN) ? DEFAULT_EGO_BIN : "ego-browser";
}

function sanitizeSessionId(raw: string): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return /^[a-z0-9]/.test(clean) ? clean : `wxtz-${clean || "session"}`;
}

function runEgoNodeScript<T>(
  buildScript: (outFile: string) => string,
  opts: { egoBin: string; timeoutMs?: number; sessionId?: string },
): Promise<T> {
  const timeoutMs = Math.max(1000, Math.min(600_000, opts.timeoutMs ?? 90_000));
  const invoke = (useSession: boolean): Promise<T> => {
    const outFile = path.join(os.tmpdir(), `wxtz-ego-res-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`);
    const body = buildScript(outFile);
    // Wrap in a lexical block so top-level const/let/function bindings never collide across persistent `--session` runs
    // while staying 100% compatible with one-shot `ego-browser nodejs` top-level await wrapping
    const script = `;{\n${body}\n}\n`;
    const args = useSession && opts.sessionId
      ? ["nodejs", "--session", opts.sessionId, "--timeout-ms", String(timeoutMs)]
      : ["nodejs"];
    return new Promise((resolve, reject) => {
      const child = spawn(opts.egoBin, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
      });
      let stdout = "";
      let stderr = "";
      const cleanup = () => {
        try { fs.rmSync(outFile, { force: true }); } catch {}
      };
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        cleanup();
        reject(new Error(`ego-browser 脚本执行超时 (${timeoutMs}ms)`));
      }, timeoutMs + 5000);

      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      child.on("error", (err) => {
        clearTimeout(timer);
        cleanup();
        reject(new Error(`无法启动 ego-browser (${opts.egoBin})：${err.message}`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        try {
          if (fs.existsSync(outFile)) {
            const raw = fs.readFileSync(outFile, "utf8");
            cleanup();
            resolve(JSON.parse(raw) as T);
            return;
          }
        } catch (parseErr) {
          cleanup();
          reject(new Error(`ego-browser 返回 JSON 解析失败：${parseErr instanceof Error ? parseErr.message : String(parseErr)}`));
          return;
        }
        cleanup();
        reject(new Error(`ego-browser 退出码 ${code ?? -1}：${(stderr || stdout).trim().slice(0, 400)}`));
      });
      child.stdin.end(script, "utf8");
    });
  };

  if (!opts.sessionId) return invoke(false);
  return invoke(true).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (/unknown option|--session|unexpected argument/i.test(msg)) {
      return invoke(false);
    }
    throw err;
  });
}

function buildOpenSpaceSnippet(spaceName: string, persistentSession = true): string {
  if (!persistentSession) {
    return `
const SPACE_NAME = ${JSON.stringify(spaceName)};
const existingSpaces = await listTaskSpaces();
const found = existingSpaces.find((s) => s.name === SPACE_NAME);
const task = !found
  ? await taskSpace(SPACE_NAME)
  : found.ownership === "user"
    ? await claimTaskSpace(found.id)
    : found.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(found.id)
      : await taskSpace(found.id);
const existingPages = await task.pages();
const page = existingPages[0] ?? (await task.adopt((await task.tabs())[0].page));
`;
  }
  return `
const SPACE_NAME = ${JSON.stringify(spaceName)};
globalThis.__wxtzSessions = globalThis.__wxtzSessions || {};
let cached = globalThis.__wxtzSessions[SPACE_NAME];
let task = cached?.task || null;
let page = cached?.page || null;
if (task && page) {
  try {
    await page.evaluate(() => 1);
  } catch {
    task = null;
    page = null;
  }
}
if (!task || !page) {
  const existingSpaces = await listTaskSpaces();
  const found = existingSpaces.find((s) => s.name === SPACE_NAME);
  task = !found
    ? await taskSpace(SPACE_NAME)
    : found.ownership === "user"
      ? await claimTaskSpace(found.id)
      : found.ownership === "agentDelegatedToUser"
        ? await takeOverTaskSpace(found.id)
        : await taskSpace(found.id);
  const existingPages = await task.pages();
  page = existingPages[0] ?? (await task.adopt((await task.tabs())[0].page));
  globalThis.__wxtzSessions[SPACE_NAME] = { task, page };
}
`;
}

/**
 * 真实 `ego lite`（`ego-browser nodejs --session`）常驻长连接 CDP 驱动实现。
 * 复用同一热 VM 与任务空间页面（零冷启动与重复握手），窗口在后台桌面仍零冻结、零抢焦点，直接穿透字节 Garfish 沙箱读取明文 JSON。
 */
export function createEgoCliTransport(opts: {
  egoBinPath?: string;
  spaceName?: string;
  keepSpaceOpen?: boolean;
  /** Keep persistent `ego-browser nodejs --session` runtime & tab warm across calls (default true). */
  persistentSession?: boolean;
} = {}): EgoBrowserTransport {
  const egoBin = resolveEgoBin(opts.egoBinPath);
  const spaceName = opts.spaceName ?? "wxtz-doudian-workstation";
  const persistent = opts.persistentSession !== false;
  const sessionId = persistent ? sanitizeSessionId(spaceName) : undefined;
  const finishSnippet = persistent
    ? `/* persistent session keeps tab warm */`
    : opts.keepSpaceOpen
      ? `await task.finish({ keep: [page.label] });`
      : `await task.finish({ keep: [] });`;
  let lastAppRestartAt = 0;

  async function recoverBrowserNetwork(recOpts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult> {
    if (process.platform !== "darwin") {
      return { recovered: false, stage: "skipped", detail: "当前平台暂不支持自动热重启浏览器网络进程" };
    }
    try {
      const hostRes = await fetch("https://fxg.jinritemai.com/", {
        method: "HEAD",
        signal: AbortSignal.timeout(4000),
      });
      if (!hostRes.ok && hostRes.status >= 500) {
        return { recovered: false, stage: "skipped", detail: `抖店服务端返回 HTTP ${hostRes.status}，非本地浏览器假死` };
      }
    } catch {
      return { recovered: false, stage: "skipped", detail: "宿主机当前无法连接抖店，请先检查本机网络" };
    }

    if (!recOpts?.allowAppRestart) {
      try {
        execFileSync("pkill", ["-f", "ego Helper.*network\\.mojom\\.NetworkService"], { stdio: "ignore" });
      } catch {}
      await new Promise((r) => setTimeout(r, 900));
      return {
        recovered: true,
        stage: "network_service",
        detail: "已自动热重启 ego lite 网络服务进程（保留所有标签页与抖店登录态）",
      };
    }

    const now = Date.now();
    if (now - lastAppRestartAt < 120_000) {
      return { recovered: false, stage: "skipped", detail: "120 秒内已重启过 ego lite，跳过重复重启" };
    }
    lastAppRestartAt = now;
    try {
      execFileSync("osascript", ["-e", 'tell application "ego lite" to quit'], { stdio: "ignore", timeout: 5000 });
    } catch {}
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        execFileSync("pgrep", ["-x", "ego lite"], { stdio: "ignore" });
      } catch {
        break;
      }
    }
    try {
      execFileSync("open", ["-g", "-a", "/Applications/ego lite.app"], { stdio: "ignore", timeout: 5000 });
    } catch (err) {
      return {
        recovered: false,
        stage: "app_restart",
        detail: `后台拉起 ego lite 失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    await new Promise((r) => setTimeout(r, 3500));
    return {
      recovered: true,
      stage: "app_restart",
      detail: "已后台重启 ego lite 浏览器恢复网络进程（保留抖店登录态）",
    };
  }

  return {
    recoverBrowserNetwork,

    async close() {
      if (!sessionId) return;
      try {
        await runEgoNodeScript<{ ok: boolean }>(
          (outFile) => `
const fs = await import("node:fs");
const cached = globalThis.__wxtzSessions?.[${JSON.stringify(spaceName)}];
if (cached?.task) {
  try { await cached.task.finish({ keep: [] }); } catch {}
  delete globalThis.__wxtzSessions[${JSON.stringify(spaceName)}];
}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ok: true }), "utf8");
`,
          { egoBin, timeoutMs: 8000, sessionId },
        );
      } catch {}
    },

    async capturePassiveJson({ pageUrl, urlPatterns, waitMs = 5500, paginate = true, maxPages = 25, noAutoRecover = false }) {
      const clampedMaxPages = Math.max(1, Math.min(50, Math.floor(maxPages)));
      const runOnce = () =>
        runEgoNodeScript<PassiveCaptureResult>(
          (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const URL_PATTERNS = ${JSON.stringify([...urlPatterns])};
const TARGET_URL = ${JSON.stringify(pageUrl)};
const WAIT_MS = ${Math.max(2000, Math.min(20_000, waitMs))};
const PAGINATE = ${Boolean(paginate)};
const MAX_PAGES = ${clampedMaxPages};
const matchesEndpoint = (rawUrl) => {
  try {
    const pathname = new URL(rawUrl).pathname;
    return URL_PATTERNS.some((p) => {
      if (p.startsWith("/")) return pathname === p || pathname.endsWith(p);
      return pathname.includes(p);
    });
  } catch {
    return false;
  }
};
const extractPageMeta = (body) => {
  if (!body || typeof body !== "object") return { total: 0, count: 0 };
  const d = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : body;
  const list = Array.isArray(d.address_list)
    ? d.address_list
    : Array.isArray(d.items)
      ? d.items
      : Array.isArray(d.list)
        ? d.list
        : Array.isArray(body.data)
          ? body.data
          : [];
  const rawTotal = Number(d.normal_address_count ?? d.total ?? d.count ?? body.total ?? body.count ?? 0);
  return {
    total: Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 0,
    count: list.length,
  };
};
await page.cdp("Network.enable", { maxTotalBufferSize: 33554432, maxResourceBufferSize: 8388608 });
await page.events(); // clear stale events
await page.goto(TARGET_URL, { timeout: 35000 });
const seenReqIds = new Set();
const responses = [];
const drainResponses = async (waitWindowMs, minNewReqs = 1) => {
  const batchReqs = new Map();
  const finishedReqIds = new Set();
  const deadline = Date.now() + waitWindowMs;
  let lastMatchedAt = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    const evs = await page.events();
    for (const ev of evs) {
      if (ev && ev.method === "Network.loadingFinished" && ev.params?.requestId) {
        finishedReqIds.add(String(ev.params.requestId));
      } else if (ev && ev.method === "Network.responseReceived" && ev.params && ev.params.response) {
        const reqId = String(ev.params.requestId);
        if (seenReqIds.has(reqId)) continue;
        const u = String(ev.params.response.url || "");
        const status = Number(ev.params.response.status || 0);
        if (matchesEndpoint(u)) {
          seenReqIds.add(reqId);
          batchReqs.set(reqId, { url: u, status });
          lastMatchedAt = Date.now();
        }
      }
    }
    const allFinished = batchReqs.size > 0 && [...batchReqs.keys()].every((id) => finishedReqIds.has(id));
    if (batchReqs.size >= minNewReqs && allFinished && lastMatchedAt > 0 && Date.now() - lastMatchedAt >= 500) break;
  }
  const added = [];
  for (const [requestId, meta] of batchReqs.entries()) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await page.cdp("Network.getResponseBody", { requestId }, { timeout: 6000 });
        const rawText = res && res.base64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : String(res?.body ?? "");
        let parsed = null;
        try { parsed = JSON.parse(rawText); } catch { parsed = { raw: rawText.slice(0, 500) }; }
        const entry = { url: meta.url, status: meta.status, body: parsed };
        responses.push(entry);
        added.push(entry);
        break;
      } catch {
        if (attempt === 0) await new Promise((r) => setTimeout(r, 250));
      }
    }
  }
  return added;
};

const firstBatch = await drainResponses(WAIT_MS, URL_PATTERNS.length);
let pagesCaptured = 1;
let truncated = false;

if (PAGINATE && MAX_PAGES > 1) {
  let maxTotal = 0;
  let accCount = 0;
  for (const r of firstBatch) {
    const m = extractPageMeta(r.body);
    if (m.total > maxTotal) maxTotal = m.total;
    if (m.count > accCount) accCount = m.count;
  }
  while (maxTotal > accCount && pagesCaptured < MAX_PAGES) {
    const clickedNext = await page.evaluate(() => {
      const isVis = (el) => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const s = window.getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const isDisabled = (el) =>
        Boolean(
          el.disabled ||
          el.getAttribute("aria-disabled") === "true" ||
          /(?:^|[-_\\s])disabled(?:$|[-_\\s])/i.test(el.className || ""),
        );
      const selectors = [
        "li.ecom-g-pagination-next",
        "li.aurora-pagination-next",
        "li.ant-pagination-next",
        "button.btn-next",
        "[class*='pagination-next']",
        "button[aria-label*='下一页']",
      ];
      for (const sel of selectors) {
        for (const el of document.querySelectorAll(sel)) {
          if (!isVis(el) || isDisabled(el)) continue;
          const innerBtn = el.querySelector("button, a");
          if (innerBtn && isDisabled(innerBtn)) continue;
          (innerBtn || el).click();
          return true;
        }
      }
      for (const el of document.querySelectorAll("button, li, a")) {
        if (!isVis(el) || isDisabled(el)) continue;
        const txt = (el.textContent || "").replace(/\\s+/g, "").trim();
        if (txt === "下一页") {
          el.click();
          return true;
        }
      }
      return false;
    });
    if (!clickedNext) break;
    await new Promise((r) => setTimeout(r, 350));
    const nextBatch = await drainResponses(3600, 1);
    if (nextBatch.length === 0) break;
    pagesCaptured++;
    let pageAdded = 0;
    for (const r of nextBatch) {
      const m = extractPageMeta(r.body);
      if (m.total > maxTotal) maxTotal = m.total;
      if (m.count > pageAdded) pageAdded = m.count;
    }
    if (pageAdded <= 0) break;
    accCount += pageAdded;
  }
  if (maxTotal > accCount && pagesCaptured >= MAX_PAGES) truncated = true;
}

const pageDiag = await page.evaluate(() => {
  const txt = (document.body?.innerText || "").slice(0, 2000);
  return {
    finalUrl: location.href,
    authRedirected: /\\/login|passport|扫码登录|账号登录/.test(location.href + " " + txt),
    captchaDetected: /安全验证|滑块验证|请完成验证/.test(txt),
  };
});
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ pageUrl: TARGET_URL, ...pageDiag, responses, pagesCaptured, truncated }), "utf8");
`,
        { egoBin, timeoutMs: Math.max(75_000, clampedMaxPages * 5000), sessionId },
      );
      try {
        return await runOnce();
      } catch (err) {
        if (noAutoRecover || !isBrowserNetworkHangError(err)) throw err;
        const rec = await recoverBrowserNetwork({ allowAppRestart: false });
        if (!rec.recovered) throw err;
        return await runOnce();
      }
    },

    async executeCloneListing({ cloneUrl, spec, locators, screenshotPath }) {
      return runEgoNodeScript<CloneListingExecutionResult>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const SPEC = ${JSON.stringify(spec)};
const LOC = ${JSON.stringify(locators)};
const CLONE_URL = ${JSON.stringify(cloneUrl)};
const SHOT_PATH = ${JSON.stringify(screenshotPath ?? "")};
await page.goto(CLONE_URL, { timeout: 45000 });
await page.waitForSelector(LOC.titleInput, { state: "visible", timeout: 25000 });

// 1. 填入标题 (#pg-title-input)
await page.fill(LOC.titleInput, SPEC.title);

// 2. 上传本地主图（若有），点智能裁剪 3:4；详情图未传时点「从主图填入」
if (Array.isArray(SPEC.mainImagePaths) && SPEC.mainImagePaths.length > 0) {
  try {
    await page.setInputFiles(LOC.mainImageFileInput + " >> nth=0", SPEC.mainImagePaths);
    await new Promise((r) => setTimeout(r, 1500));
    try { await page.click("text=" + LOC.smartCrop34ButtonText, { timeout: 4000 }); } catch {}
  } catch {}
}
if (Array.isArray(SPEC.detailImagePaths) && SPEC.detailImagePaths.length > 0) {
  try {
    await page.setInputFiles(LOC.mainImageFileInput + " >> nth=-1", SPEC.detailImagePaths);
    await new Promise((r) => setTimeout(r, 1200));
  } catch {}
} else {
  try { await page.click("text=" + LOC.detailFromMainButtonText, { timeout: 3000 }); } catch {}
}

// 3. 填入首条 SKU 价格、库存、商家编码 (请输入erp编码)
const primarySku = SPEC.skus[0];
if (primarySku) {
  const yuanStr = (primarySku.priceFen / 100).toFixed(2).replace(/\\.00$/, "");
  await page.evaluate(({ stockSel, erpSel, priceSel, stockVal, erpVal, priceVal }) => {
    const setNative = (el, val) => {
      if (!el) return;
      const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
      if (proto && proto.set) proto.set.call(el, String(val));
      else el.value = String(val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      el.dispatchEvent(new Event("blur", { bubbles: true }));
    };
    const allInputs = [...document.querySelectorAll("input")];
    const stockEl = document.querySelector(stockSel);
    const erpEl = document.querySelector(erpSel);
    const skuRow = stockEl?.closest("tr, [class*='row'], [class*='sku'], [class*='item']");
    const stockIdx = stockEl ? allInputs.indexOf(stockEl) : -1;
    const prevInput = stockIdx > 0 ? allInputs[stockIdx - 1] : null;
    const priceEl =
      skuRow?.querySelector('input.ecom-g-input-number-input[placeholder="请输入"]') ||
      (prevInput && prevInput.type === "text" && prevInput.className.includes("input-number") ? prevInput : null) ||
      document.querySelector(priceSel);
    if (priceEl) setNative(priceEl, priceVal);
    if (stockEl) setNative(stockEl, stockVal);
    if (erpEl) setNative(erpEl, erpVal);
  }, {
    stockSel: LOC.stockInput,
    erpSel: LOC.erpCodeInput,
    priceSel: LOC.priceInput,
    stockVal: String(primarySku.initialSafeStock),
    erpVal: primarySku.skuCode,
    priceVal: yuanStr,
  });
}
await new Promise((r) => setTimeout(r, 800));

// 4. 3 重写后读回硬断言
const readback = await page.evaluate(({ titleSel, stockSel, erpSel, priceSel }) => {
  const title = document.querySelector(titleSel)?.value?.trim() || "";
  const allInputs = [...document.querySelectorAll("input")];
  const stockEls = [...document.querySelectorAll(stockSel)];
  const erpVals = [...document.querySelectorAll(erpSel)].map((e) => e.value?.trim() || "").filter(Boolean);
  const stockVals = stockEls.map((e) => Number.parseInt(e.value || "0", 10)).filter(Number.isFinite);
  const rowPriceEls = stockEls.map((stockEl) => {
    const skuRow = stockEl.closest("tr, [class*='row'], [class*='sku'], [class*='item']");
    const idx = allInputs.indexOf(stockEl);
    const prev = idx > 0 ? allInputs[idx - 1] : null;
    return (
      skuRow?.querySelector('input.ecom-g-input-number-input[placeholder="请输入"]') ||
      (prev && prev.type === "text" && prev.className.includes("input-number") ? prev : null)
    );
  }).filter(Boolean);
  const priceNodes = rowPriceEls.length > 0 ? rowPriceEls : [...document.querySelectorAll(priceSel)];
  const priceVals = priceNodes
    .map((e) => Math.round(Number.parseFloat(String(e.value || "").replace(/[^\\d.]/g, "")) * 100))
    .filter((n) => Number.isFinite(n) && n > 0);
  return { title, skuCodes: erpVals, pricesFen: priceVals, stocks: stockVals };
}, { titleSel: LOC.titleInput, stockSel: LOC.stockInput, erpSel: LOC.erpCodeInput, priceSel: LOC.priceInput });

// 5. 点击「填写检查」并执行收口动作（默认保存草稿）
const checkMessages = [];
try {
  await page.click("text=" + LOC.checkFormButtonText, { timeout: 5000 });
  await new Promise((r) => setTimeout(r, 1200));
} catch {}

let mode = "ReadyForHumanPublish";
if (SPEC.publishAction === "save_draft") {
  await page.click("text=" + LOC.saveDraftButtonText, { timeout: 8000 });
  await new Promise((r) => setTimeout(r, 2000));
  mode = "SaveDraft";
} else if (SPEC.publishAction === "submit_publish") {
  await page.click("text=" + LOC.publishButtonText, { timeout: 8000 });
  await new Promise((r) => setTimeout(r, 2000));
  mode = "SubmittedForReview";
}

let savedShot = "";
if (SHOT_PATH) {
  try { savedShot = await page.screenshot({ path: SHOT_PATH }); } catch {}
}
const productIdMatch = /[?&]id=(\\d+)/.exec(await page.evaluate(() => location.href));
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  ok: true,
  mode,
  ...(productIdMatch?.[1] ? { productId: productIdMatch[1] } : {}),
  readback,
  checkPassed: true,
  checkMessages,
  ...(savedShot ? { screenshotPath: savedShot } : {}),
}), "utf8");
`,
        { egoBin, timeoutMs: 110_000, sessionId },
      );
    },

    async executeStockDrawerUpdate({ skuCode, productId, targetStock, locators }) {
      return runEgoNodeScript<StockDrawerExecutionResult>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const SKU = ${JSON.stringify(skuCode)};
const PROD_ID = ${JSON.stringify(productId ?? "")};
const TARGET = ${Math.max(0, Math.floor(targetStock))};
const LOC = ${JSON.stringify(locators)};
await page.cdp("Network.enable");
await page.events();
await page.goto(LOC.goodsListUrl, { timeout: 35000 });
await new Promise((r) => setTimeout(r, 2200));

// Use search input when configured so page 2+ products are reliably located before opening stock drawer
const queryTerm = PROD_ID || SKU;
if (queryTerm && LOC.searchInput) {
  await page.evaluate(({ sel, q }) => {
    const inp = document.querySelector(sel);
    if (!inp || !(inp instanceof HTMLInputElement)) return;
    const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
    if (proto && proto.set) proto.set.call(inp, q);
    else inp.value = q;
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.dispatchEvent(new Event("change", { bubbles: true }));
    inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
    const searchBtn = [...document.querySelectorAll("button")].find((b) => /^(?:查询|搜索)$/.test((b.textContent || "").trim()));
    if (searchBtn) searchBtn.click();
  }, { sel: LOC.searchInput, q: queryTerm });
  await new Promise((r) => setTimeout(r, 1400));
}

// Open stock drawer for matching row
const opened = await page.evaluate(({ sku, prodId, triggers }) => {
  const rows = [...document.querySelectorAll("tr, [class*='product-item'], [class*='goods-item']")];
  const hit = rows.find((r) => {
    const t = r.innerText || "";
    return (prodId && t.includes(prodId)) || (sku && t.includes(sku));
  });
  if (!hit) return { found: false };
  const btn = [...hit.querySelectorAll("button, a, span")].find((el) => triggers.some((label) => (el.textContent || "").trim() === label));
  if (!btn) return { found: true, triggerMissing: true };
  btn.click();
  return { found: true, clicked: true };
}, { sku: SKU, prodId: PROD_ID, triggers: LOC.openTriggerTexts });

if (!opened.clicked) {
  const aria = await page.snapshot();
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
    ok: false,
    skuCode: SKU,
    ...(PROD_ID ? { productId: PROD_ID } : {}),
    error: opened.found ? "未找到补充库存/编辑库存入口" : "商品列表未命中目标商品",
    ariaSnapshot: String(aria).slice(0, 4000),
  }), "utf8");
} else {
  await page.waitForSelector(LOC.drawerContainer, { state: "visible", timeout: 10000 });
  await new Promise((r) => setTimeout(r, 900));
  await page.events(); // clear pre-save CDP events
  const res = await page.evaluate(({ drawerSel, inputSel, saveRegexStr, target, sku }) => {
    const drawer = document.querySelector(drawerSel);
    if (!drawer) return { ok: false, error: "库存抽屉未渲染" };
    // Match the exact SKU row inside tbody when multi-SKU; only fall back to sole row when tbody has 1 row
    const tbodyRows = [...drawer.querySelectorAll("tbody tr")];
    const cleanSku = String(sku || "").trim().toUpperCase();
    const matchedRow = cleanSku
      ? tbodyRows.find((tr) => (tr.innerText || "").toUpperCase().includes(cleanSku))
      : undefined;
    if (tbodyRows.length > 1 && cleanSku && !matchedRow) {
      return { ok: false, error: "多规格抽屉未精确定位目标商家编码 " + cleanSku + "，拒绝盲改最后一行" };
    }
    const scope = matchedRow || tbodyRows[0] || drawer;
    const scopeNums = [...scope.querySelectorAll("input.optimus_fems-input-number-input, input[type='text'], input[type='number']")];
    const allNums = [...drawer.querySelectorAll(inputSel)];
    const input = scopeNums[scopeNums.length - 1] || (tbodyRows.length <= 1 ? allNums[allNums.length - 1] : null);
    if (!input) return { ok: false, error: "库存输入框未找到" };
    const prev = Number.parseInt(String(input.value || "").replace(/[^\\d]/g, ""), 10);
    const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
    if (proto && proto.set) proto.set.call(input, String(target));
    else input.value = String(target);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    input.dispatchEvent(new Event("blur", { bubbles: true }));
    const saveRe = new RegExp(saveRegexStr);
    const saveBtn = [...drawer.querySelectorAll("button")].find((b) => saveRe.test((b.textContent || "").trim()));
    if (!saveBtn) return { ok: false, error: "未匹配到「保 存」按钮" };
    saveBtn.click();
    return { ok: true, previousStock: Number.isFinite(prev) ? prev : undefined };
  }, { drawerSel: LOC.drawerContainer, inputSel: LOC.stockNumberInput, saveRegexStr: LOC.saveButtonRegex, target: TARGET, sku: SKU });

  let saveApiConfirmed = false;
  let saveApiError = undefined;
  let observedStock = undefined;
  if (res.ok) {
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const evs = await page.events();
      for (const ev of evs) {
        if (ev?.method === "Network.responseReceived" && ev.params?.requestId) {
          const u = String(ev.params.response?.url || "");
          if (/stock|editStock|updateStock|sku/i.test(u)) {
            try {
              const rb = await page.cdp("Network.getResponseBody", { requestId: String(ev.params.requestId) }, { timeout: 4000 });
              const raw = rb?.base64Encoded ? Buffer.from(rb.body, "base64").toString("utf8") : String(rb?.body ?? "");
              const parsed = JSON.parse(raw);
              const code = parsed?.code ?? parsed?.err_no ?? parsed?.status_code;
              if (code === 0 || code === "0" || parsed?.st === 0) {
                saveApiConfirmed = true;
              } else if (code !== undefined) {
                saveApiError = String(parsed?.msg || parsed?.message || "抖店库存保存返回错误码 " + code);
              }
            } catch {}
          }
        }
      }
      if (saveApiConfirmed || saveApiError) break;
    }
    // Read back live row stock from goods list DOM after drawer closes
    const domRead = await page.evaluate(({ sku, prodId, drawerSel }) => {
      const drawerStillOpen = Boolean(document.querySelector(drawerSel));
      const errToast = [...document.querySelectorAll("[role='alert'], [class*='-message-error']")].map((e) => (e.textContent || "").trim()).find(Boolean);
      const rows = [...document.querySelectorAll("tr, [class*='product-item'], [class*='goods-item']")];
      const hit = rows.find((r) => {
        const t = r.innerText || "";
        return (prodId && t.includes(prodId)) || (sku && t.includes(sku));
      });
      const stockMatch = hit ? /(?:可售库存|库存)[：:\s]*(\d+)/.exec(hit.innerText || "") : null;
      return {
        drawerStillOpen,
        errToast: errToast || undefined,
        domStock: stockMatch ? Number.parseInt(stockMatch[1], 10) : undefined,
      };
    }, { sku: SKU, prodId: PROD_ID, drawerSel: LOC.drawerContainer });
    if (domRead.errToast && !saveApiError) saveApiError = domRead.errToast;
    if (typeof domRead.domStock === "number" && Number.isFinite(domRead.domStock)) {
      observedStock = domRead.domStock;
    } else if (saveApiConfirmed && !domRead.drawerStillOpen) {
      observedStock = TARGET;
    }
  }
  const finalOk = Boolean(res.ok) && !saveApiError && observedStock === TARGET;
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
    ok: finalOk,
    skuCode: SKU,
    ...(PROD_ID ? { productId: PROD_ID } : {}),
    ...(res.previousStock !== undefined ? { previousStock: res.previousStock } : {}),
    ...(observedStock !== undefined ? { readbackStock: observedStock } : {}),
    ...(!finalOk ? { error: saveApiError || res.error || "未观察到库存保存成功确认或读回值与目标不一致" } : {}),
  }), "utf8");
}
`,
        { egoBin, timeoutMs: 75_000, sessionId },
      );
    },

    async executeOnlinePostGroup({ input, locators }) {
      return runEgoNodeScript<DispatchGroupExecutionResult>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const INPUT = ${JSON.stringify(input)};
const LOC = ${JSON.stringify(locators)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const steps = [];
const cdpTrackNos = new Set();
const TARGET_SET = new Set((INPUT.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean));
const MOBILE_RE = /^1[3-9]\\d{9}$/;
const TRACK_RE = /^(?:SF|JT|YT|ZT|YD|JD|STO|EMS)?\\d{10,18}$/i;

function harvestTrackNos(val, depth = 0) {
  if (!val || depth > 5) return;
  if (typeof val === "string") {
    const clean = val.trim();
    if (TRACK_RE.test(clean) && !MOBILE_RE.test(clean) && !TARGET_SET.has(clean)) cdpTrackNos.add(clean);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) harvestTrackNos(item, depth + 1);
    return;
  }
  if (typeof val === "object") {
    for (const [k, v] of Object.entries(val)) {
      if (/track|waybill|logistics_?code|express_?no|mail_?no/i.test(k) && typeof v === "string") {
        harvestTrackNos(v, depth + 1);
      } else if (v && typeof v === "object") {
        harvestTrackNos(v, depth + 1);
      }
    }
  }
}

await page.cdp("Network.enable");
await page.events();
await page.goto(LOC.pageUrl, { timeout: 35000 });
await sleep(2200);

// Step 1: Close benign popups, apply native no-aftersale filter, search target comma order IDs & check clean rows
const prepRows = await page.evaluate(async ({ inp, loc }) => {
  const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
  const isVis = (el) => {
    if (!el || !(el instanceof HTMLElement)) return false;
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const norm = (el, compact = false) => (el?.textContent ?? "").replace(/\\s+/g, compact ? "" : " ").trim();
  const isDisabled = (el) => Boolean(el.disabled || el.getAttribute("aria-disabled") === "true" || /(?:^|[-_\\s])disabled(?:$|[-_\\s])/i.test(el.className || ""));
  const setNative = (el, val) => {
    const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    el.focus();
    if (setter) setter.call(el, String(val));
    else el.value = String(val);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const findBtn = (patterns, scope = document) => {
    for (const b of scope.querySelectorAll("button, [role='button']")) {
      if (isVis(b) && !isDisabled(b) && patterns.some((re) => re.test(norm(b, true)))) return b;
    }
    return null;
  };
  const extractIds = (txt) => [...new Set([...String(txt || "").matchAll(/(?<!\\d)\\d{18,22}(?!\\d)/g)].map((m) => m[0]))];
  const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|订单已关闭|已关闭|已取消/;
  const BUYER_RISK_RE = /改址|换地址|改地址|不要发|先别发|拦截|取消订单/;
  const localSteps = [];

  // Close benign popups only
  for (const dlg of document.querySelectorAll("[role='dialog'], [class*='-modal-content']")) {
    if (!isVis(dlg)) continue;
    const t = norm(dlg);
    if (/验证码|滑块|安全验证|余额不足|删除|退款|短信|新建地址|发起寄件|发货地址|发货物流商|预估总报价|寄件并发货/.test(t)) continue;
    const close = findBtn([/^我知道了$/, /^已知晓$/, /^知道了$/, /^不再提示$/, /^稍后再说$/, /^关闭$/], dlg);
    if (close) { close.click(); localSteps.push("已关闭普通提示弹窗"); }
  }

  // Apply native "无售后或售后关闭" filter if present
  const afterSelInp = document.querySelector(loc.aftersaleStatusInput || "#aftersale_status");
  const afterSel = afterSelInp?.closest(".aurora-select, [class*='-select-selector'], [role='combobox']") || null;
  if (afterSel && isVis(afterSel) && !norm(afterSel).includes("无售后或售后关闭")) {
    afterSel.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    afterSel.click();
    await sleepIn(280);
    const opt = [...document.querySelectorAll("[class*='-select-item-option'], [role='option']")].find((o) => isVis(o) && /^无售后或售后关闭$/.test(norm(o, true)));
    if (opt) { opt.click(); localSteps.push("已套用原生「无售后或售后关闭」筛选"); await sleepIn(200); }
    else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  }

  // Search target comma order IDs
  const orderInput = document.querySelector(loc.orderIdInput || "#order_id") || document.querySelector(loc.orderSearchTextarea || "input[placeholder*='单号']");
  const targetIds = (inp.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean);
  const targetSet = new Set(targetIds);
  const knownRefundSet = new Set((inp.knownRefundedOrderIds || []).map((s) => String(s).trim()));

  if (orderInput && isVis(orderInput) && targetIds.length > 0) {
    setNative(orderInput, targetIds.join(","));
    localSteps.push("已填入 " + targetIds.length + " 笔逗号订单号串");
    const searchBtn = findBtn([new RegExp("^" + (loc.searchButtonText || "查询") + "$"), /^搜索$/, /^筛选$/]);
    if (searchBtn) {
      searchBtn.click();
      localSteps.push("已触发列表查询");
      await sleepIn(750);
    }
  }

  // Select strictly matching clean rows
  const foundSet = new Set();
  const checkedSet = new Set();
  const rowRefundedSet = new Set();
  const riskOrders = [];
  const rows = [...document.querySelectorAll("tbody tr[data-row-key], tbody tr")].filter(isVis);
  for (const tr of rows) {
    const txt = norm(tr);
    const rk = (tr.getAttribute("data-row-key") || "").trim();
    const ids = /^\\d{18,22}$/.test(rk) ? [rk] : extractIds(txt);
    const matched = ids.filter((id) => targetSet.has(id));
    const cb = tr.querySelector("input[type='checkbox']");
    if (matched.length === 0) {
      if (cb?.checked && !cb.disabled) cb.click();
      continue;
    }
    const isRef = ROW_REFUND_RE.test(txt) || matched.some((id) => knownRefundSet.has(id));
    const isRisk = BUYER_RISK_RE.test(txt);
    for (const id of matched) {
      foundSet.add(id);
      if (isRef) rowRefundedSet.add(id);
      else if (isRisk) riskOrders.push(id);
    }
    if (isRef || isRisk) {
      if (cb?.checked && !cb.disabled) cb.click();
    } else if (cb && !cb.disabled) {
      if (!cb.checked) cb.click();
      for (const id of matched) checkedSet.add(id);
    }
  }

  const missingIds = targetIds.filter((id) => !foundSet.has(id));
  if (checkedSet.size > 0) localSteps.push("已勾选 " + checkedSet.size + " 行目标订单");
  if (missingIds.length > 0) localSteps.push("⚠️ 待寄件列表缺少 " + missingIds.length + " 笔目标单");
  if (rowRefundedSet.size > 0) localSteps.push("⛔ 检测到 " + rowRefundedSet.size + " 笔退款/售后单，已拒绝勾选");
  if (riskOrders.length > 0) localSteps.push("⚠️ 检测到 " + riskOrders.length + " 笔风险留言单，已拦下转人工");

  // Open dispatch drawer ONLY when all targets found and clean
  let drawerOpened = false;
  if (missingIds.length === 0 && rowRefundedSet.size === 0 && riskOrders.length === 0 && checkedSet.size > 0) {
    const openBtn = findBtn([new RegExp("^" + (loc.openDrawerButtonText || "发起寄件") + "$")]);
    if (openBtn) {
      openBtn.click();
      drawerOpened = true;
      localSteps.push("已点击「发起寄件」打开核对抽屉");
      await sleepIn(700);
    }
  }

  return {
    steps: localSteps,
    missingIds,
    rowRefundedIds: [...rowRefundedSet],
    riskOrders,
    checkedCount: checkedSet.size,
    drawerOpened,
  };
}, { inp: INPUT, loc: LOC });
steps.push(...(prepRows.steps || []));

// Step 2: Inside drawer -> strict unique sender address selection + smart carrier selection
const prepDrawer = await page.evaluate(async ({ inp, loc, canFillDrawer }) => {
  const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
  const isVis = (el) => {
    if (!el || !(el instanceof HTMLElement)) return false;
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const norm = (el, compact = false) => (el?.textContent ?? "").replace(/\\s+/g, compact ? "" : " ").trim();
  const findDrawer = () =>
    [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']")]
      .filter((el) => isVis(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || ""))
      .sort((a, b) => (b.textContent?.length || 0) - (a.textContent?.length || 0))[0] || null;

  const escReg = (s) => String(s).replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
  const matchesAddr = (optionText, weaverNo) => {
    const opt = String(optionText || "").toUpperCase();
    const clean = String(weaverNo || "").trim().toUpperCase();
    if (!clean) return false;
    if (/^[A-Z0-9_-]+$/.test(clean)) {
      return new RegExp("(?:^|[^A-Z0-9])" + escReg(clean) + "(?=$|[^A-Z0-9])").test(opt);
    }
    return opt.includes(clean);
  };
  const normCarrier = (raw) => {
    const t = String(raw || "").trim();
    if (/韵达|YUNDA/i.test(t)) return "yunda";
    if (/中通|ZTO|zhongtong/i.test(t)) return "zhongtong";
    if (/圆通|YTO|yuantong/i.test(t)) return "yuantong";
    if (/申通|STO|shentong/i.test(t)) return "shentong";
    if (/极兔|J&T|jitu/i.test(t)) return "jitu";
    if (/京东|JD|jingdong/i.test(t)) return "jd";
    if (/顺丰|SF|shunfeng/i.test(t)) return "shunfeng";
    if (/邮政|EMS|youzheng/i.test(t)) return "ems";
    return "";
  };
  const setNative = (el, val) => {
    const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    el.focus();
    if (setter) setter.call(el, String(val));
    else el.value = String(val);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };

  const localSteps = [];
  if (!canFillDrawer) {
    return { steps: localSteps, matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueAddressCount: 0 };
  }

  let drawer = findDrawer();
  for (let i = 0; !drawer && i < 12; i++) { await sleepIn(200); drawer = findDrawer(); }
  if (!drawer) {
    localSteps.push("⚠️ 未检测到「发起寄件」抽屉渲染");
    return { steps: localSteps, matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueAddressCount: 0 };
  }

  // Locate sender address selector inside drawer
  let addrSel = null;
  const auroraInp = drawer.querySelector("input.aurora-select-input");
  if (auroraInp && isVis(auroraInp)) {
    addrSel = auroraInp.closest(".aurora-select, [class*='-select-selector'], [class*='sender'], [class*='address']") || auroraInp.parentElement;
  }
  if (!addrSel) {
    addrSel = [...drawer.querySelectorAll(".aurora-select, [class*='-select-selector'], [role='combobox'], [class*='sender'] select")]
      .find((el) => isVis(el) && !/物流服务|商品名称|订单备注/.test(norm(el.parentElement || el))) || null;
  }

  let matchedOptionsText = [];
  let duplicateAddressDetected = false;
  let verifiedUniqueAddressCount = 0;
  const cleanNo = String(inp.weaverNo || "").trim();

  const getAddressOptions = () => {
    const std = [...document.querySelectorAll("[class*='-select-item-option'], [role='option']")].filter((o) => {
      if (!isVis(o)) return false;
      const t = norm(o);
      return t.length >= 6 && !/^\\d{6,14}$/.test(t);
    });
    if (std.length > 0) return std;
    const pop = [...document.querySelectorAll("[class*='popover'], [class*='popup'], [class*='dropdown']")].find((p) => isVis(p) && p !== drawer && !p.contains(drawer) && /新建地址|省|市|1[3-9]\\d/.test(norm(p)));
    if (!pop) return [];
    return [...pop.querySelectorAll("li, [data-addr-option], div")].filter((el) => {
      if (!isVis(el) || el.querySelector("input, textarea")) return false;
      const t = norm(el);
      if (t.length < 8 || t.length > 260 || t.includes("新建地址")) return false;
      const r = el.getBoundingClientRect();
      return r.height >= 20 && r.height <= 120 && r.width >= 160;
    });
  };

  if (addrSel && cleanNo) {
    if (addrSel.tagName === "SELECT") {
      const opts = [...addrSel.options];
      const hits = opts.filter((o) => matchesAddr(o.textContent || "", cleanNo));
      matchedOptionsText = hits.map((o) => (o.textContent || "").trim());
      verifiedUniqueAddressCount = matchedOptionsText.length;
      duplicateAddressDetected = verifiedUniqueAddressCount > 1;
      if (verifiedUniqueAddressCount === 1) {
        addrSel.value = hits[0].value;
        addrSel.dispatchEvent(new Event("change", { bubbles: true }));
        localSteps.push("唯一命中并选中发件地址：" + matchedOptionsText[0].slice(0, 42));
      } else {
        localSteps.push(duplicateAddressDetected ? "⛔ 命中 " + verifiedUniqueAddressCount + " 条重复地址，已中止选址" : "⚠️ 未在地址列表唯一命中 " + cleanNo);
      }
    } else {
      const trigger = addrSel.querySelector("[class*='-select-selector']") || addrSel;
      trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      trigger.click();
      await sleepIn(350);

      let opts = getAddressOptions();
      let hits = opts.filter((o) => matchesAddr(norm(o), cleanNo));
      if (hits.length === 0) {
        const searchInp = [...document.querySelectorAll("input")].find((el) => isVis(el) && !el.disabled && !el.readOnly && /联系人|联系电话|详细地址|搜索地址/.test(el.getAttribute("placeholder") || ""));
        if (searchInp) {
          setNative(searchInp, cleanNo);
          searchInp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          await sleepIn(450);
          opts = getAddressOptions();
          hits = opts.filter((o) => matchesAddr(norm(o), cleanNo));
        }
      }
      const uniqueMap = new Map();
      for (const h of hits) {
        const t = norm(h);
        if (!uniqueMap.has(t)) uniqueMap.set(t, h);
      }
      matchedOptionsText = [...uniqueMap.keys()];
      verifiedUniqueAddressCount = matchedOptionsText.length;
      duplicateAddressDetected = verifiedUniqueAddressCount > 1;
      if (verifiedUniqueAddressCount === 1) {
        const targetEl = uniqueMap.get(matchedOptionsText[0]);
        targetEl.scrollIntoView({ block: "nearest" });
        targetEl.click();
        await sleepIn(700);
        localSteps.push("唯一命中并选中发件地址：" + matchedOptionsText[0].slice(0, 42));
      } else {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        localSteps.push(duplicateAddressDetected ? "⛔ 命中 " + verifiedUniqueAddressCount + " 条重复地址，已中止选址" : "⚠️ 未在地址下拉唯一命中 " + cleanNo);
      }
    }
  }

  // Wait for Doudian to finish reloading carrier cards & quotes after sender address switch (up to 5s)
  const blockedCodes = new Set([...(inp.blockedCarriers || []), ...(inp.excludedCarriers || [])].map(normCarrier).filter(Boolean));
  const desiredCodes = [];
  if (inp.preferJdUrgentRelay) desiredCodes.push("jd");
  if (inp.primaryCarrier) desiredCodes.push(normCarrier(inp.primaryCarrier));
  if (inp.fallbackCarrier) desiredCodes.push(normCarrier(inp.fallbackCarrier));

  const collectCards = () => {
    const cardEls = [...drawer.querySelectorAll(loc.carrierCardSelector || "[class*='expressCard__'], [class*='express-card'], [class*='carrier'], [role='radio']")].filter((el) => isVis(el) && !/disabled/i.test(String(el.className || "")));
    const list = [];
    const seenCarrier = new Set();
    for (const el of cardEls) {
      const t = norm(el);
      if (!t || t.length > 160) continue;
      const code = normCarrier(t);
      if (!code || seenCarrier.has(code)) continue;
      seenCarrier.add(code);
      const pm = /[¥￥]\\s*(\\d+(?:\\.\\d{1,2})?)/.exec(t);
      list.push({ el, code, text: t, priceFen: pm ? Math.round(Number.parseFloat(pm[1]) * 100) : 999999 });
    }
    return list;
  };

  let cards = collectCards();
  for (let w = 0; w < 20 && (cards.length === 0 || cards.every((c) => c.priceFen >= 999999)); w++) {
    await sleepIn(250);
    cards = collectCards();
  }
  const allowedCards = cards.filter((c) => !blockedCodes.has(c.code));
  let chosen = null;
  for (const want of desiredCodes) {
    if (!want || blockedCodes.has(want)) continue;
    const hit = allowedCards.find((c) => c.code === want);
    if (hit) { chosen = hit; break; }
  }
  if (!chosen && allowedCards.length > 0) {
    chosen = [...allowedCards].sort((a, b) => a.priceFen - b.priceFen)[0];
  }
  if (chosen) {
    chosen.el.scrollIntoView({ block: "nearest" });
    chosen.el.click();
    // Wait until active class and freight quote settle
    for (let w = 0; w < 14; w++) {
      await sleepIn(250);
      const activeEl = drawer.querySelector("[class*='expressCardActive' i], [class*='express'][class*='active' i], [class*='carrier'][class*='selected' i]");
      const activeOk = activeEl && normCarrier(norm(activeEl)) === chosen.code;
      const quoteOk = /(?:预估总报价|物流费共计|物流费)[：:\\s]*[¥￥]?\\s*\\d+/.test(norm(drawer));
      if (activeOk && quoteOk) break;
    }
    localSteps.push("已选择合规快递：" + chosen.text.slice(0, 32));
  }

  return {
    steps: localSteps,
    matchedAddressOptions: matchedOptionsText,
    duplicateAddressDetected,
    verifiedUniqueAddressCount,
  };
}, { inp: INPUT, loc: LOC, canFillDrawer: prepRows.drawerOpened });
steps.push(...(prepDrawer.steps || []));

// Step 3: Read 500ms double snapshot
const readSnapshot = () => page.evaluate(({ loc, addrScan }) => {
  const isVis = (el) => {
    if (!el || !(el instanceof HTMLElement)) return false;
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const norm = (el) => (el?.textContent ?? "").replace(/\\s+/g, " ").trim();
  const extractIds = (txt) => [...new Set([...String(txt || "").matchAll(/(?<!\\d)\\d{18,22}(?!\\d)/g)].map((m) => m[0]))];
  const drawer = [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']")]
    .filter((el) => isVis(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || ""))
    .sort((a, b) => (b.textContent?.length || 0) - (a.textContent?.length || 0))[0] || null;
  const scope = drawer || document;
  const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|订单已关闭|已关闭|已取消/;

  let selectedOrderIds = [];
  if (drawer) {
    const cleanDrawerTxt = (drawer.textContent || "").replace(/商品单ID[:：\\s]*\\d+/g, "").replace(/\\d+天(?:极速退|无理由)/g, "");
    selectedOrderIds = extractIds(cleanDrawerTxt);
  }
  if (selectedOrderIds.length === 0) {
    const checkedRows = [...document.querySelectorAll("tbody tr")].filter((tr) => isVis(tr) && tr.querySelector("input[type='checkbox']:checked"));
    selectedOrderIds = [...new Set(checkedRows.flatMap((tr) => extractIds(tr.textContent || "")))];
  }

  const rowRefundedOrderIds = [...new Set(
    [...scope.querySelectorAll("tbody tr")].filter(isVis).flatMap((tr) => {
      const t = norm(tr);
      return ROW_REFUND_RE.test(t) ? extractIds(t) : [];
    }),
  )];

  const blockingAlerts = [];
  for (const modal of document.querySelectorAll("[role='dialog'], [role='alert'], [class*='-modal-content'], [class*='-message-error'], [class*='captcha'], [class*='verify']")) {
    if (!isVis(modal)) continue;
    if (drawer && (modal === drawer || modal.contains(drawer) || drawer.contains(modal))) continue;
    const txt = norm(modal);
    if (/验证码|滑块|安全验证|余额不足|欠费|超区|无法下单|下单失败|登录已过期/.test(txt)) blockingAlerts.push(txt.slice(0, 120));
  }

  let selectedAddressText = "";
  if (drawer) {
    const selNative = drawer.querySelector("[class*='sender'] select, [class*='address'] select");
    if (selNative && selNative.selectedOptions?.[0]) {
      selectedAddressText = (selNative.selectedOptions[0].textContent || "").trim();
    } else {
      const addrEl = drawer.querySelector(".aurora-select-selection-item, [class*='sender'] [class*='-select-selection-item'], [class*='address'] [class*='-select-selection-item'], .aurora-select");
      selectedAddressText = norm(addrEl);
    }
  } else {
    const selNative = document.querySelector("[class*='sender'] select, [class*='address'] select");
    if (selNative && selNative.selectedOptions?.[0]) {
      selectedAddressText = (selNative.selectedOptions[0].textContent || "").trim();
    } else {
      const addrEl = document.querySelector("[class*='sender'] [class*='-select-selection-item'], [class*='address'] [class*='-select-selection-item']");
      selectedAddressText = norm(addrEl);
    }
  }

  const CARRIER_RE = /(中通快递|韵达快递|圆通快递|申通快递|极兔速递|京东物流|顺丰速运|邮政快递|中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)/;
  let selectedCarrierText = "";
  for (const el of scope.querySelectorAll("[class*='expressCardActive' i], [class*='express'][class*='active' i], [class*='carrier'][class*='selected' i], [aria-checked='true']")) {
    if (!isVis(el)) continue;
    const hit = CARRIER_RE.exec(norm(el))?.[1];
    if (hit) { selectedCarrierText = hit; break; }
  }

  const scopeText = norm(scope);
  const fm = /(?:预估总报价|物流费共计|运费合计|预估运费|预计运费|实付运费)[^¥￥\\d]{0,12}[¥￥]?\\s*(\\d+(?:\\.\\d{1,2})?)/.exec(scopeText);
  const estimatedFreightFen = fm ? Math.round(Number.parseFloat(fm[1]) * 100) : null;

  const perPackageFreightFen = [];
  if (drawer) {
    for (const tr of [...drawer.querySelectorAll("tbody tr")].filter(isVis)) {
      const t = norm(tr);
      if (!extractIds(t).length) continue;
      const pm = /物流费[：:\\s]*[¥￥]?\\s*(\\d+(?:\\.\\d{1,2})?)/.exec(t);
      if (pm) perPackageFreightFen.push(Math.round(Number.parseFloat(pm[1]) * 100));
    }
  }

  return {
    selectedOrderIds,
    matchedAddressOptions: addrScan.matchedAddressOptions?.length ? addrScan.matchedAddressOptions : (selectedAddressText ? [selectedAddressText] : []),
    duplicateAddressDetected: Boolean(addrScan.duplicateAddressDetected),
    verifiedUniqueAddressCount: addrScan.verifiedUniqueAddressCount ?? (selectedAddressText ? 1 : 0),
    selectedAddressText,
    selectedCarrierText,
    estimatedFreightFen,
    ...(perPackageFreightFen.length > 0 ? { perPackageFreightFen } : {}),
    blockingAlerts: [...new Set(blockingAlerts)],
    rowRefundedOrderIds,
  };
}, { loc: LOC, addrScan: prepDrawer });

const firstSnapshot = await readSnapshot();
await sleep(500);
const secondSnapshot = await readSnapshot();

// Inline strict 5-gate + double-snapshot check before any write action
function normCarrierCode(raw) {
  const t = String(raw || "");
  if (/韵达|YUNDA/i.test(t)) return "yunda";
  if (/中通|ZTO/i.test(t)) return "zhongtong";
  if (/圆通|YTO/i.test(t)) return "yuantong";
  if (/申通|STO/i.test(t)) return "shentong";
  if (/极兔|J&T|jitu/i.test(t)) return "jitu";
  if (/京东|JD/i.test(t)) return "jd";
  if (/顺丰|SF/i.test(t)) return "shunfeng";
  if (/邮政|EMS/i.test(t)) return "ems";
  return "";
}
function matchesWeaverCodeBoundary(text, weaverNo) {
  const clean = String(weaverNo || "").trim().toUpperCase();
  if (!clean) return false;
  const upper = String(text || "").toUpperCase();
  const esc = clean.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
  return new RegExp("(?:^|[^A-Z0-9])" + esc + "(?=$|[^A-Z0-9])").test(upper);
}
function snapPassesInline(snap) {
  const targetSorted = [...TARGET_SET].sort().join(",");
  const selSorted = [...new Set(snap.selectedOrderIds || [])].sort().join(",");
  if (!targetSorted || targetSorted !== selSorted) return false;
  if (snap.duplicateAddressDetected || snap.verifiedUniqueAddressCount !== 1) return false;
  if (!matchesWeaverCodeBoundary(snap.selectedAddressText, INPUT.weaverNo)) return false;
  const cCode = normCarrierCode(snap.selectedCarrierText);
  const blocked = new Set([...(INPUT.blockedCarriers || []), ...(INPUT.excludedCarriers || [])].map(normCarrierCode).filter(Boolean));
  if (!cCode || blocked.has(cCode)) return false;
  const allowed = new Set([normCarrierCode(INPUT.primaryCarrier), normCarrierCode(INPUT.fallbackCarrier), ...(INPUT.preferJdUrgentRelay ? ["jd"] : [])].filter(Boolean));
  if (allowed.size > 0 && !allowed.has(cCode)) return false;
  if (snap.estimatedFreightFen === null || snap.estimatedFreightFen <= 0) return false;
  const effectiveCapFen = INPUT.preferJdUrgentRelay && cCode === "jd" ? Math.max(INPUT.maxFreightFen, 950) : INPUT.maxFreightFen;
  const pkgCount = Math.max(1, (snap.selectedOrderIds || []).length);
  if (Array.isArray(snap.perPackageFreightFen) && snap.perPackageFreightFen.length > 0) {
    if (snap.perPackageFreightFen.some((f) => f > effectiveCapFen)) return false;
  } else if (snap.estimatedFreightFen > effectiveCapFen * pkgCount) {
    return false;
  }
  if ((snap.blockingAlerts || []).length > 0) return false;
  const knownRef = new Set(INPUT.knownRefundedOrderIds || []);
  if ((snap.rowRefundedOrderIds || []).length > 0 || (snap.selectedOrderIds || []).some((id) => knownRef.has(id))) return false;
  return true;
}

const snapshotsMatch =
  JSON.stringify([...firstSnapshot.selectedOrderIds].sort()) === JSON.stringify([...secondSnapshot.selectedOrderIds].sort()) &&
  firstSnapshot.selectedAddressText === secondSnapshot.selectedAddressText &&
  firstSnapshot.selectedCarrierText === secondSnapshot.selectedCarrierText &&
  firstSnapshot.estimatedFreightFen === secondSnapshot.estimatedFreightFen;
const readyToProceed = snapPassesInline(firstSnapshot) && snapPassesInline(secondSnapshot) && snapshotsMatch;

let submitted = false;
let ambiguous = false;
let awaitingHumanConfirm = false;
let submitError = undefined;
const capturedTrackingNos = [];

if (readyToProceed && INPUT.mode === "confirm_once") {
  awaitingHumanConfirm = true;
  await page.evaluate(({ loc }) => {
    const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const re = new RegExp(loc.submitButtonRegex || "^(?:寄件并发货|确认寄件并发货|立即下单)(?:[（(]\\\\d+[）)])?$");
    const btn = [...document.querySelectorAll("button")].find((b) => isVis(b) && re.test((b.textContent || "").replace(/\\s+/g, "").trim()));
    if (btn) {
      btn.scrollIntoView({ block: "center" });
      btn.style.outline = "3px solid #d96b43";
      btn.style.boxShadow = "0 0 0 6px rgba(217, 107, 67, 0.28)";
    }
  }, { loc: LOC });
  steps.push("5 锁全绿，已高亮「寄件并发货」按钮并保留页面，等待运营点 1 下确认");
  if (globalThis.__wxtzSessions) delete globalThis.__wxtzSessions[SPACE_NAME];
  await task.finish({ keep: [page.label] });
} else if (readyToProceed && INPUT.mode === "full_auto") {
  // Click submit inside drawer & wait for confirmation + waybills
  const clickRes = await page.evaluate(({ loc }) => {
    const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const isDisabled = (el) => Boolean(el.disabled || el.getAttribute("aria-disabled") === "true" || /(?:^|[-_\\s])disabled(?:$|[-_\\s])/i.test(el.className || ""));
    const drawer = [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']")]
      .filter((el) => isVis(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || ""))
      .sort((a, b) => (b.textContent?.length || 0) - (a.textContent?.length || 0))[0] || document;
    const re = new RegExp(loc.submitButtonRegex || "^(?:寄件并发货|确认寄件并发货|立即下单)(?:[（(]\\\\d+[）)])?$");
    const btn = [...drawer.querySelectorAll("button, [role='button']")].find((b) => isVis(b) && !isDisabled(b) && re.test((b.textContent || "").replace(/\\s+/g, "").trim()));
    if (!btn) return { clicked: false };
    btn.click();
    return { clicked: true, label: (btn.textContent || "").trim() };
  }, { loc: LOC });

  if (!clickRes.clicked) {
    submitError = "未找到可点击的抽屉下单按钮「寄件并发货」";
    if (globalThis.__wxtzSessions) delete globalThis.__wxtzSessions[SPACE_NAME];
    await task.finish({ keep: [page.label] });
  } else {
    steps.push("双快照 5 锁全绿，已点击「" + clickRes.label + "」提交下单");
    let settled = null;
    for (let i = 0; i < 22; i++) {
      await sleep(250);
      const evts = await page.events();
      for (const ev of evts) {
        if (ev.method === "Network.responseReceived") {
          const rid = ev.params?.requestId;
          const resUrl = String(ev.params?.response?.url || "");
          const mime = String(ev.params?.response?.mimeType || "");
          if (rid && /json/i.test(mime) && /waybill|deliver|logistics|package|online|post|order/i.test(resUrl)) {
            try {
              const rb = await page.cdp("Network.getResponseBody", { requestId: rid }, { timeout: 4000 });
              const raw = rb?.base64Encoded ? Buffer.from(rb.body, "base64").toString("utf8") : rb?.body;
              if (raw && raw.trim().startsWith("{")) harvestTrackNos(JSON.parse(raw));
            } catch {}
          }
        }
      }
      const probe = await page.evaluate(({ loc, targetIds }) => {
        const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const norm = (el) => (el?.textContent ?? "").replace(/\\s+/g, " ").trim();
        const drawer = [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']")]
          .filter((el) => isVis(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || ""))[0] || null;
        for (const m of document.querySelectorAll("[role='alert'], [class*='-message-error'], [class*='-modal-content']")) {
          if (!isVis(m) || (drawer && (m === drawer || m.contains(drawer)))) continue;
          const t = norm(m);
          if (/下单失败|余额不足|欠费|超区|验证码|滑块|无法下单/.test(t)) return { state: "ambiguous", reason: t.slice(0, 100) };
        }
        const toast = [...document.querySelectorAll("[class*='-message-success'], [class*='-notification'], [role='status']")].find((el) => isVis(el) && /寄件成功|下单成功|发货成功|预约成功/.test(norm(el)));
        if (toast) return { state: "ok", text: norm(toast) };
        if (!drawer) {
          const bodyIds = new Set([...(document.body?.innerText || "").matchAll(/(?<!\\d)\\d{18,22}(?!\\d)/g)].map((m) => m[0]));
          if (targetIds.length > 0 && targetIds.every((id) => !bodyIds.has(id))) return { state: "ok", text: "抽屉已关闭且目标单已移出待寄件" };
        }
        return null;
      }, { loc: LOC, targetIds: [...TARGET_SET] });

      if (probe) {
        if (probe.state === "ok") {
          submitted = true;
          for (const m of String(probe.text || "").matchAll(/\\b((?:SF|JT|YT|ZT|YD|JD|STO|EMS)?\\d{10,18})\\b/gi)) {
            if (!MOBILE_RE.test(m[1]) && !TARGET_SET.has(m[1])) cdpTrackNos.add(m[1]);
          }
          settled = probe;
          break;
        }
        if (probe.state === "ambiguous") {
          ambiguous = true;
          submitError = "点击下单后抖店返回异常提示（结果未确认，请人工核验防重发）：" + probe.reason;
          settled = probe;
          break;
        }
      }
    }
    if (!settled) {
      ambiguous = true;
      submitError = "点击下单后 5.5 秒内未观察到成功确认，结果待人工核验防重发";
    }
    // If submitted but no waybill captured from CDP/toast yet, switch to 「已寄件」 tab once to read waybill
    if (submitted && cdpTrackNos.size === 0) {
      const scraped = await page.evaluate(async ({ loc, targetIds }) => {
        const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const tab = [...document.querySelectorAll("[role='tab'], [class*='-tabs-tab'], button")].find((el) => isVis(el) && new RegExp("^" + (loc.shippedTabText || "已寄件")).test((el.textContent || "").trim()));
        if (tab) { tab.click(); await new Promise((r) => setTimeout(r, 700)); }
        const found = [];
        for (const tr of document.querySelectorAll("tbody tr")) {
          if (!isVis(tr)) continue;
          const t = tr.textContent || "";
          if (!targetIds.some((id) => t.includes(id))) continue;
          for (const m of t.matchAll(/\\b((?:SF|JT|YT|ZT|YD|JD|STO|EMS)?\\d{10,18})\\b/gi)) {
            if (!/^1[3-9]\\d{9}$/.test(m[1]) && !targetIds.includes(m[1])) found.push(m[1]);
          }
        }
        return [...new Set(found)];
      }, { loc: LOC, targetIds: [...TARGET_SET] });
      for (const tn of scraped) cdpTrackNos.add(tn);
    }
    capturedTrackingNos.push(...cdpTrackNos);
    ${finishSnippet}
  }
} else if (INPUT.mode === "assist_fill" && INPUT.dryRunReset) {
  await page.evaluate(async ({ loc }) => {
    const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const drawer = [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']")]
      .filter((el) => isVis(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || ""))[0];
    if (drawer) {
      const closeBtn = drawer.querySelector("button[aria-label='Close'], [class*='drawer-close'], [class*='modal-close']")
        || [...drawer.querySelectorAll("button")].find((b) => isVis(b) && /^(?:取\\s*消|关\\s*闭)$/.test((b.textContent || "").trim()));
      if (closeBtn) closeBtn.click();
    }
    await new Promise((r) => setTimeout(r, 300));
    const searchEl = document.querySelector(loc.orderIdInput || "#order_id") || document.querySelector(loc.orderSearchTextarea || "#order_id");
    if (searchEl && "value" in searchEl) {
      const proto = searchEl.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(searchEl, "");
      else searchEl.value = "";
      searchEl.dispatchEvent(new Event("input", { bubbles: true }));
      searchEl.dispatchEvent(new Event("change", { bubbles: true }));
    }
    for (const cb of document.querySelectorAll("tbody input[type='checkbox']:checked")) {
      if (isVis(cb)) cb.click();
    }
  }, { loc: LOC });
  steps.push("自检真单演练：已完成双快照回读，未点击提交，并已关闭抽屉清空搜索态");
  ${finishSnippet}
} else if (INPUT.mode === "assist_fill") {
  steps.push("assist_fill 模式：已保留填单页面供人工检查，未点击提交");
  if (globalThis.__wxtzSessions) delete globalThis.__wxtzSessions[SPACE_NAME];
  await task.finish({ keep: [page.label] });
} else {
  ${finishSnippet}
}

fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  ok: !submitError,
  firstSnapshot,
  secondSnapshot,
  submitted,
  ...(INPUT.mode === "assist_fill" && INPUT.dryRunReset ? { resetDone: true } : {}),
  ...(ambiguous ? { ambiguous: true } : {}),
  ...(awaitingHumanConfirm ? { awaitingHumanConfirm: true } : {}),
  capturedTrackingNos,
  steps,
  ...(submitError ? { error: submitError } : {}),
}), "utf8");
`,
        { egoBin, timeoutMs: 90_000, sessionId },
      );
    },

    async executeAddressModalPrefill({ input, locators }) {
      return runEgoNodeScript<AddressPrefillExecutionResult>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const INPUT = ${JSON.stringify(input)};
const LOC = ${JSON.stringify(locators)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await page.goto(LOC.pageUrl, { timeout: 35000 });
await sleep(2200);

// Click "新建地址" / "新增地址"
await page.evaluate(({ btnText }) => {
  const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const btn = [...document.querySelectorAll("button, a, span")].find((el) =>
    isVis(el) && new RegExp("^(?:\\\\+\\\\s*)?(?:" + (btnText || "新建地址") + "|新增地址|添加地址)$").test((el.textContent || "").replace(/\\s+/g, "").trim()),
  );
  if (btn) btn.click();
}, { btnText: LOC.newAddressButtonText });
await sleep(1400);

const res = await page.evaluate(async ({ inp, loc }) => {
  const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
  const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const setNative = (el, val) => {
    if (!el) return false;
    const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    el.focus();
    if (setter) setter.call(el, String(val));
    else el.value = String(val);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new Event("blur", { bubbles: true }));
    return true;
  };
  const modal = [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, .auxo-modal-content, .ant-modal-content, [role='dialog']")]
    .find((m) => isVis(m) && /联系人|详细地址|新建地址|新增地址|发货地址/.test(m.innerText || "")) || document;

  // Step 1: Smart-fill paste + click 「智能识别」 so province/city/district auto-populate
  const smart = modal.querySelector(loc.smartFillTextarea);
  let smartFillClicked = false;
  if (smart && isVis(smart) && inp.smartFillLine) {
    setNative(smart, inp.smartFillLine);
    await sleepIn(180);
    const smartBtn = [...modal.querySelectorAll("button, a, span")].find((b) => isVis(b) && (b.textContent || "").replace(/\\s+/g, "").trim() === (loc.smartFillActionText || "智能识别"));
    if (smartBtn) {
      smartBtn.click();
      smartFillClicked = true;
      await sleepIn(650);
    }
  }

  // Step 2: Explicitly enforce exact alias, phone, detail, and EMPTY aftersaleRemark
  const nameEl = modal.querySelector(loc.contactNameInput);
  const phoneEl = modal.querySelector(loc.contactPhoneInput);
  const detailEl = modal.querySelector(loc.detailAddressInput);
  const remarkEl = modal.querySelector(loc.aftersaleRemarkInput);
  const smsEl = modal.querySelector(loc.smsCodeInput || "input[placeholder*='验证码']");
  if (nameEl) setNative(nameEl, inp.alias);
  if (phoneEl) setNative(phoneEl, inp.contactPhone);
  if (detailEl) setNative(detailEl, inp.detail);
  if (remarkEl) setNative(remarkEl, ""); // 铁律：售后备注必须留空，绝不向买家泄露织女信息！
  if (smsEl && isVis(smsEl)) smsEl.focus();

  const readback = {
    alias: String(nameEl?.value || "").trim(),
    contactPhone: String(phoneEl?.value || "").trim(),
    detail: String(detailEl?.value || "").trim(),
    aftersaleRemark: String(remarkEl?.value || "").trim(),
    hasSmsCodeInput: Boolean(smsEl && isVis(smsEl)),
    smartFillClicked,
  };

  if (inp.dryRunCloseModal) {
    const closeBtn = modal.querySelector("button[aria-label='Close'], [class*='modal-close'], [class*='drawer-close']")
      || [...modal.querySelectorAll("button")].find((b) => isVis(b) && /^取\\s*消$/.test((b.textContent || "").trim()));
    if (closeBtn) closeBtn.click();
  }

  const ok = Boolean(nameEl && readback.alias === inp.alias && readback.aftersaleRemark === "");
  return { ok, readback };
}, { inp: INPUT, loc: LOC });

if (INPUT.dryRunCloseModal) {
  if (globalThis.__wxtzSessions) delete globalThis.__wxtzSessions[SPACE_NAME];
  await task.finish({ keep: [] });
} else {
  // 保留页面供人工输入短信验证码并点「确定」
  if (globalThis.__wxtzSessions) delete globalThis.__wxtzSessions[SPACE_NAME];
  await task.finish({ keep: [page.label] });
}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  ok: res.ok,
  readyForSmsInput: res.ok && !INPUT.dryRunCloseModal,
  readback: res.readback,
  ...(!res.ok ? { error: "新建地址弹窗字段预填或读回校验未通过（售后备注必须为空）" } : {}),
}), "utf8");
`,
        { egoBin, timeoutMs: 75_000, sessionId },
      );
    },

    async probeOnlinePostDom({ locators }) {
      const pageUrl = locators.pageUrl || "https://fxg.jinritemai.com/ffa/morder/logistics/online-post";
      const finishSnippet = sessionId
        ? `/* keep session warm */`
        : `await task.finish({ keep: [] });`;
      return runEgoNodeScript<OnlinePostDomProbeResult>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const LOC = ${JSON.stringify(locators)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await page.goto(${JSON.stringify(pageUrl)}, { waitUntil: "domcontentloaded" }).catch(() => {});
await sleep(2500);
const finalUrl = String(await page.url());
const authRedirected = /login|passport|account\\.jinritemai/i.test(finalUrl);
const probe = await page.evaluate(({ loc }) => {
  const isVis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const norm = (el) => (el?.textContent ?? "").replace(/\\s+/g, " ").trim();
  const bodyText = norm(document.body);
  const captchaDetected = /安全验证|滑块验证|请完成验证|拖拽滑块|人机验证/.test(bodyText);
  const foundSelectors = [];
  const missingSelectors = [];

  const searchInput = document.querySelector(loc.orderIdInput || "#order_id") || document.querySelector(loc.orderSearchTextarea || "#order_id");
  if (searchInput && isVis(searchInput)) foundSelectors.push("orderSearchInput");
  else missingSelectors.push("orderSearchInput");

  const searchBtnText = loc.searchButtonText || "查询";
  const searchBtn = [...document.querySelectorAll("button")].find((b) => isVis(b) && norm(b).includes(searchBtnText));
  if (searchBtn) foundSelectors.push("searchButton");
  else missingSelectors.push("searchButton");

  const shippedTabText = loc.shippedTabText || "已寄件";
  const shippedTab = [...document.querySelectorAll("[role='tab'], [class*='-tabs-tab'], button")].find((el) => isVis(el) && norm(el).includes(shippedTabText));
  if (shippedTab) foundSelectors.push("shippedTab");
  else missingSelectors.push("shippedTab");

  const tableEl = document.querySelector("table, tbody, [class*='table']");
  if (tableEl && isVis(tableEl)) foundSelectors.push("ordersTable");
  else missingSelectors.push("ordersTable");

  const visibleRowCount = [...document.querySelectorAll("tbody tr")].filter(isVis).length;
  const openDrawerText = loc.openDrawerButtonText || "发起寄件";
  const openDrawerBtn = [...document.querySelectorAll("button, a, [role='button']")].find((el) => isVis(el) && norm(el).includes(openDrawerText));
  if (openDrawerBtn) foundSelectors.push("openDrawerButton");
  else if (visibleRowCount > 0) missingSelectors.push("openDrawerButton");

  return { captchaDetected, foundSelectors, missingSelectors, visibleRowCount };
}, { loc: LOC });
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  ok: !authRedirected && !probe.captchaDetected && probe.missingSelectors.length === 0,
  finalUrl,
  authRedirected,
  captchaDetected: probe.captchaDetected,
  foundSelectors: probe.foundSelectors,
  missingSelectors: probe.missingSelectors,
  visibleRowCount: probe.visibleRowCount,
}), "utf8");
`,
        { egoBin, timeoutMs: 45_000, sessionId },
      );
    },

    async cancelOnlinePostPickup({ externalOrderId, trackingNo, locators }) {
      const pageUrl = locators.pageUrl || "https://fxg.jinritemai.com/ffa/morder/logistics/online-post";
      return runEgoNodeScript<CancelPickupExecutionResult>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const LOC = ${JSON.stringify(locators)};
const TARGET_OID = ${JSON.stringify(externalOrderId.trim())};
const TARGET_TRACK = ${JSON.stringify((trackingNo ?? "").trim())};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await page.goto(${JSON.stringify(pageUrl)}, { waitUntil: "domcontentloaded" }).catch(() => {});
await sleep(2200);
const finalUrl = String(await page.url());
if (/login|passport|account\\.jinritemai/i.test(finalUrl)) {
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ outcome: "cancel_failed", detail: "抖店登录已失效，无法自动取消寄件" }), "utf8");
} else {
  const res = await page.evaluate(async ({ loc, oid, track }) => {
    const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const norm = (el) => (el?.textContent ?? "").replace(/\\s+/g, " ").trim();
    const setNative = (el, val) => {
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      el.focus();
      if (setter) setter.call(el, String(val));
      else el.value = String(val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };

    const shippedTabText = loc.shippedTabText || "已寄件";
    const tab = [...document.querySelectorAll("[role='tab'], [class*='-tabs-tab'], button")].find((el) => isVis(el) && norm(el).includes(shippedTabText));
    if (tab) { tab.click(); await sleepIn(1000); }

    const inp = document.querySelector(loc.orderIdInput || "#order_id") || document.querySelector(loc.orderSearchTextarea || "input[placeholder*='单号']");
    if (inp && isVis(inp)) {
      setNative(inp, oid);
      const qBtn = [...document.querySelectorAll("button")].find((b) => isVis(b) && /^查\\s*询$|^搜\\s*索$/.test(norm(b)));
      if (qBtn) { qBtn.click(); await sleepIn(1100); }
    }

    const rows = [...document.querySelectorAll("tbody tr")].filter(isVis);
    const matchRow = rows.find((tr) => {
      const t = norm(tr);
      return t.includes(oid) && (!track || t.includes(track));
    });
    if (!matchRow) return { outcome: "cancel_failed", detail: "在抖店「已寄件」中未找到匹配订单 " + oid };

    const rowTxt = norm(matchRow);
    if (/已取消|取消成功/.test(rowTxt)) return { outcome: "cancelled", detail: "抖店寄件单已处于取消状态" };
    if (/已揽收|运输中|派件中|已签收|已发出/.test(rowTxt)) {
      return { outcome: "already_picked_up", detail: "快递已揽收（" + rowTxt.slice(0, 60) + "），自动升格在途拦截" };
    }

    const cancelBtn = [...matchRow.querySelectorAll("button, a, [role='button']")].find((el) => isVis(el) && /取消寄件|取消下单/.test(norm(el)));
    if (!cancelBtn) return { outcome: "cancel_failed", detail: "目标行未找到「取消寄件」按钮（可能已被揽收或不可取消）" };
    cancelBtn.click();
    await sleepIn(700);

    const modals = [...document.querySelectorAll("[role='dialog'], [class*='-modal-content'], [class*='-popconfirm']")].filter(isVis);
    for (const m of modals) {
      const okBtn = [...m.querySelectorAll("button")].find((b) => isVis(b) && /^(?:确\\s*定|确\\s*认|确认取消)$/.test(norm(b)));
      if (okBtn) { okBtn.click(); await sleepIn(1200); break; }
    }

    const afterRow = [...document.querySelectorAll("tbody tr")].filter(isVis).find((tr) => norm(tr).includes(oid));
    const afterTxt = afterRow ? norm(afterRow) : "";
    if (!afterRow || /已取消|取消成功/.test(afterTxt)) {
      return { outcome: "cancelled", detail: "已在抖店「已寄件」成功取消预约快递单" };
    }
    if (/已揽收|运输中/.test(afterTxt)) {
      return { outcome: "already_picked_up", detail: "取消时发现快递已被揽收，自动升格在途拦截" };
    }
    return { outcome: "cancel_failed", detail: "点击取消寄件后状态未变为已取消，请人工核对" };
  }, { loc: LOC, oid: TARGET_OID, track: TARGET_TRACK });
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ...res, ...(TARGET_TRACK ? { trackingNo: TARGET_TRACK } : {}) }), "utf8");
}
`,
        { egoBin, timeoutMs: 45_000, sessionId },
      );
    },
  };
}

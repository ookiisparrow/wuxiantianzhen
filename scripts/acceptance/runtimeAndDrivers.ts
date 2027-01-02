import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import {
  REPO_ROOT,
  readDbSnapshot,
  sleep,
  waitForCondition,
  type fetchJson,
  type IsolatedServerHandle,
  type PersistedDbSnapshot,
} from "../sim/_lib/cloudSim.ts";
import type { SimWeaverSpec } from "../sim/_lib/twinFixtures.ts";
import { runEgoBrowserScript, type ChaosState } from "../sim/_lib/twinStack.ts";
import { isRecord, type ModalSpySnapshot, type StepRecord } from "./types.ts";

export interface RankedMpDevtoolsWindow {
  windowId: number;
  bounds: { x: number; y: number; width: number; height: number };
  isOnScreen: boolean;
  area: number;
}

export function rankMpDevtoolsWindows(windows: ReadonlyArray<Record<string, unknown>>): RankedMpDevtoolsWindow[] {
  const candidates: RankedMpDevtoolsWindow[] = [];
  for (const w of windows) {
    if (typeof w.title !== "string" || !w.title.includes("mp-weaver")) continue;
    if (typeof w.window_id !== "number" || !Number.isFinite(w.window_id)) continue;
    if (!isRecord(w.bounds)) continue;
    const x = Number(w.bounds.x);
    const y = Number(w.bounds.y);
    const width = Number(w.bounds.width);
    const height = Number(w.bounds.height);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) continue;
    if (width <= 0 || height <= 0) continue;
    candidates.push({
      windowId: w.window_id,
      bounds: { x, y, width, height },
      isOnScreen: w.is_on_screen === true,
      area: width * height,
    });
  }
  candidates.sort((a, b) => {
    if (a.isOnScreen !== b.isOnScreen) return a.isOnScreen ? -1 : 1;
    if (a.area !== b.area) return b.area - a.area;
    return a.windowId - b.windowId;
  });
  return candidates;
}

export const WEAVER_PROJ = path.join(REPO_ROOT, "packages/mp-weaver");

interface WechatIdeResponse {
  ok?: boolean;
  status?: string;
  taskId?: string;
  result?: unknown;
}

interface CuaAxElement {
  element_token?: string;
  role?: string;
  label?: string;
  description?: string;
  value?: string;
  actions?: string[];
  frame?: { x: number; y: number; w: number; h: number };
}

export function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to acquire ephemeral port")));
        return;
      }
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function makeFreshOrderId(): string {
  const tsTail = String(Date.now()).slice(-10);
  const prefix = "69261232";
  const sum = [...(prefix + tsTail)].reduce((acc, ch) => acc + Number(ch), 0);
  const check = (sum % 9) + 1;
  const id = `${prefix}${tsTail}${check}`;
  assert(/^\d{19}$/.test(id) && !id.endsWith("0000"), `Invalid generated orderId: ${id}`);
  return id;
}

export function computeUnifiedStartAnchor(realStartMs: number): {
  startClockMs: number;
  baseOffsetMs: number;
  dispatchEnd: string;
  dispatchStart: string;
} {
  const baseOffsetMs = -16 * 60_000;
  const startClockMs = realStartMs + baseOffsetMs;
  const cst = new Date(realStartMs + 8 * 3600_000);
  const cstMins = cst.getUTCHours() * 60 + cst.getUTCMinutes();
  const inNormalWindow = cstMins >= 8 * 60 && cstMins <= 20 * 60 + 45;
  return {
    startClockMs,
    baseOffsetMs,
    dispatchStart: inNormalWindow ? "08:00" : "00:00",
    dispatchEnd: inNormalWindow ? "21:00" : "23:59",
  };
}

export function writeClockPreload(tmpDir: string): { preloadPath: string; dynOffsetFile: string } {
  const preloadPath = path.join(tmpDir, "clock-preload.cjs");
  const dynOffsetFile = path.join(tmpDir, "dynamic-offset.txt");
  fs.writeFileSync(dynOffsetFile, "0", "utf8");
  const src = `"use strict";
const fs = require("node:fs");
const OrigDate = globalThis.Date;
const origNow = OrigDate.now.bind(OrigDate);
const baseOffset = Number(process.env.WXTZ_SIM_BASE_OFFSET_MS || "0") || 0;
const dynFile = process.env.WXTZ_SIM_DYNAMIC_OFFSET_FILE || "";
let lastCheck = 0;
let cachedDyn = 0;
function currentOffset() {
  if (!dynFile) return baseOffset;
  const now = origNow();
  if (now - lastCheck >= 40) {
    lastCheck = now;
    try {
      const raw = fs.readFileSync(dynFile, "utf8").trim();
      const n = Number(raw);
      if (Number.isFinite(n)) cachedDyn = n;
    } catch (_err) {
      return baseOffset + cachedDyn;
    }
  }
  return baseOffset + cachedDyn;
}
function SimDate(...args) {
  if (!(this instanceof SimDate)) {
    return new OrigDate(origNow() + currentOffset()).toString();
  }
  if (args.length === 0) {
    return new OrigDate(origNow() + currentOffset());
  }
  return new OrigDate(...args);
}
SimDate.prototype = OrigDate.prototype;
Object.setPrototypeOf(SimDate, OrigDate);
SimDate.now = function now() { return origNow() + currentOffset(); };
SimDate.UTC = OrigDate.UTC.bind(OrigDate);
SimDate.parse = OrigDate.parse.bind(OrigDate);
globalThis.Date = SimDate;
`;
  fs.writeFileSync(preloadPath, src, "utf8");
  return { preloadPath, dynOffsetFile };
}

export function writeDynamicOffsetAtomic(dynOffsetFile: string, offsetMs: number): void {
  const tmp = `${dynOffsetFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, String(Math.round(offsetMs)), "utf8");
  fs.renameSync(tmp, dynOffsetFile);
}

export function startMockAlertWebhookServer(): Promise<{
  port: number;
  url: string;
  received: Array<{ ts: number; path: string; body: unknown }>;
  close: () => Promise<void>;
}> {
  const received: Array<{ ts: number; path: string; body: unknown }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: unknown = raw;
      try {
        parsed = raw ? JSON.parse(raw) : {};
      } catch (_parseErr) {
        parsed = raw;
      }
      received.push({ ts: Date.now(), path: req.url || "/", body: parsed });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ errcode: 0, errmsg: "ok", ok: true }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object") return reject(new Error("Webhook server failed to bind"));
      resolve({
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}/alert-hook`,
        received,
        close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
      });
    });
  });
}

export function createMpDriver(opts: { outDir: string; cuaSession: string; screenshots: string[] }) {
  const { outDir, cuaSession, screenshots } = opts;
  const mockedWxMethods = new Set<string>();

  const ideRaw = (tool: string, args: string[] = []): unknown => {
    const out = execFileSync("wechatide", ["-c", "antigravity", tool, ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const s = out.indexOf("{");
    const e = out.lastIndexOf("}");
    if (s < 0 || e < s) throw new Error(`Unexpected wechatide ${tool} output: ${out.slice(0, 400)}`);
    const parsed = JSON.parse(out.slice(s, e + 1)) as WechatIdeResponse;
    const resObj = isRecord(parsed.result) ? parsed.result : null;
    if (parsed.status === "pending" || resObj?.status === "pending") {
      throw new Error(`ENV_BLOCKED_WECHATIDE_PENDING:${tool}:${String(resObj?.taskId ?? parsed.taskId ?? "")}`);
    }
    if (!parsed.ok || resObj?.success === false) {
      throw new Error(`wechatide ${tool} failed: ${JSON.stringify(parsed).slice(0, 600)}`);
    }
    return parsed.result;
  };

  const ideObj = (tool: string, args: string[] = []): Record<string, unknown> => {
    const r = ideRaw(tool, args);
    return isRecord(r) ? r : {};
  };

  const nav = (action: string, url?: string, extra: string[] = []) =>
    ideObj("automation_navigate", ["--project", WEAVER_PROJ, "--action", action, ...(url ? ["--url", url] : []), ...extra]);

  const tapRaw = (selector: string, extra: string[] = []) =>
    ideObj("automation_element_action", ["--project", WEAVER_PROJ, "--action", "tap", "--selector", selector, ...extra]);

  const queryAll = (selector: string) =>
    ideObj("automation_page_action", ["--project", WEAVER_PROJ, "--action", "querySelectorAll", "--selector", selector]);

  const getData = (dataPath = "") =>
    ideObj("automation_page_action", ["--project", WEAVER_PROJ, "--action", "getData", ...(dataPath ? ["--data-path", dataPath] : [])]).data;

  const evalFn = (fnSource: string) => {
    const r = ideObj("automation_evaluate", ["--project", WEAVER_PROJ, "--fn-source", fnSource]);
    return isRecord(r.result) ? r.result.result : r.result;
  };

  const runtimeInfo = () => ideObj("automation_runtime_info", ["--project", WEAVER_PROJ, "--action", "currentPage"]);

  const countQueryMatches = (res: Record<string, unknown>): number => {
    if (Array.isArray(res.elements)) return res.elements.length;
    if (Array.isArray(res.data)) return res.data.length;
    if (typeof res.count === "number") return res.count;
    if (isRecord(res.data) && typeof res.data.count === "number") return res.data.count;
    return 0;
  };

  const findWorkingSelector = (candidates: readonly string[], label: string): string => {
    const details: string[] = [];
    for (const sel of candidates) {
      try {
        const cnt = countQueryMatches(queryAll(sel));
        if (cnt > 0) return sel;
        details.push(`${sel}:0`);
      } catch (err) {
        details.push(`${sel}:err(${err instanceof Error ? err.message.slice(0, 80) : String(err)})`);
      }
    }
    throw new Error(`No matching selector for ${label}: tried [${details.join(", ")}]`);
  };

  const queryBoundingRects = (selector: string): Array<{ left: number; right: number; top: number; bottom: number; width: number; height: number }> => {
    const fn = `function() {
      return new Promise(function(resolve) {
        wx.createSelectorQuery().selectAll(${JSON.stringify(selector)}).boundingClientRect(function(rects) {
          resolve(Array.isArray(rects) ? rects : []);
        }).exec();
      });
    }`;
    const res = evalFn(fn);
    return Array.isArray(res) ? (res as Array<{ left: number; right: number; top: number; bottom: number; width: number; height: number }>) : [];
  };

  const tapSlotted = async (selector: string, index: number, label: string, timeoutMs = 8_000): Promise<{ x: number; y: number }> => {
    const deadline = Date.now() + timeoutMs;
    let lastCount = 0;
    while (Date.now() < deadline) {
      const rects = queryBoundingRects(selector);
      lastCount = rects.length;
      const r = rects[index];
      if (r && r.width > 0 && r.height > 0) {
        const x = Math.round(r.left + r.width / 2);
        const y = Math.round(r.top + r.height / 2);
        console.log(`[tap:rect] ${label} -> ${selector}[${index}] @ (${x}, ${y})`);
        ideObj("automation_element_action", ["--project", WEAVER_PROJ, "--action", "tap", "--x", String(x), "--y", String(y)]);
        return { x, y };
      }
      await sleep(250);
    }
    throw new Error(`tapSlotted timeout (${label}): ${selector}[${index}] not ready (lastCount=${lastCount})`);
  };

  const inputFormField = (field: string, value: string, label: string): void => {
    const sel = `[data-field="${field}"]`;
    console.log(`[input:form-field] ${label} -> ${sel}`);
    ideObj("automation_element_action", [
      "--project", WEAVER_PROJ,
      "--action", "trigger",
      "--selector", sel,
      "--type", "input",
      "--detail", JSON.stringify({ value }),
      "--wait-for-selector", sel,
    ]);
  };

  const mockWx = (method: string, resultObj: Record<string, unknown>) => {
    assert(
      method !== "previewImage" && method !== "showModal",
      `mockWx('${method}') is strictly forbidden in v2! Only hardware camera/scan boundaries may be mocked.`,
    );
    ideObj("automation_wx_api", ["--project", WEAVER_PROJ, "--action", "mock", "--method", method, "--result", JSON.stringify(resultObj)]);
    mockedWxMethods.add(method);
  };

  const restoreAllWx = () => {
    for (const m of mockedWxMethods) {
      try {
        ideObj("automation_wx_api", ["--project", WEAVER_PROJ, "--action", "restore", "--method", m]);
      } catch (err) {
        console.warn(`[cleanup] restoreAllWx(${m}) ignored:`, err instanceof Error ? err.message : String(err));
      }
    }
    mockedWxMethods.clear();
  };

  const cuaCall = (tool: string, args: Record<string, unknown> = {}): Record<string, unknown> => {
    const out = execFileSync("cua-driver", ["call", tool, JSON.stringify(args)], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    const parsed = JSON.parse(out) as unknown;
    if (!isRecord(parsed)) throw new Error(`Unexpected cua-driver ${tool} output: ${out.slice(0, 400)}`);
    if (
      tool === "get_window_state" &&
      parsed.degraded === true &&
      String(parsed.degraded_reason ?? "").includes("screen_locked")
    ) {
      throw new Error(`ENV_BLOCKED_SCREEN_LOCKED: ${String(parsed.degraded_reason)}`);
    }
    return parsed;
  };

  const resolveMpDevtoolsWindows = (): { pid: number; candidates: RankedMpDevtoolsWindow[] } => {
    try {
      execFileSync("cua-driver", ["status"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 10_000 });
    } catch (err) {
      console.warn("[cua] status warm-up returned non-zero:", err instanceof Error ? err.message : String(err));
    }
    const appsRes = cuaCall("list_apps", {});
    const apps = Array.isArray(appsRes.apps) ? (appsRes.apps as Array<Record<string, unknown>>) : [];
    const wxApp = apps.find(
      (a) => a.running === true && (a.launch_path === "/Applications/wechatwebdevtools.app" || a.name === "wechatwebdevtools"),
    );
    assert(wxApp && typeof wxApp.pid === "number" && wxApp.pid > 0, "ENV_BLOCKED_CUA_NO_WECHATDEVTOOLS: wechatwebdevtools process not found");
    const winRes = cuaCall("list_windows", { pid: wxApp.pid });
    const windows = Array.isArray(winRes.windows) ? (winRes.windows as Array<Record<string, unknown>>) : [];
    const candidates = rankMpDevtoolsWindows(windows);
    assert(
      candidates.length > 0,
      `ENV_BLOCKED_CUA_NO_MP_WINDOW: mp-weaver window not found (pid=${wxApp.pid})`,
    );
    return { pid: wxApp.pid, candidates };
  };

  const resolveMpDevtoolsWindow = (): { pid: number; windowId: number; bounds: { x: number; y: number; width: number; height: number } } => {
    const { pid, candidates } = resolveMpDevtoolsWindows();
    const best = candidates[0]!;
    return { pid, windowId: best.windowId, bounds: best.bounds };
  };

  const hasPreviewCounter = (elements: readonly CuaAxElement[]): boolean =>
    elements.some((el) => el.role === "AXStaticText" && (el.value === "/" || el.label === "/"));

  const dismissMpPreviewOverlayViaCua = async (expectedIndexLabel: "1" | "2"): Promise<void> => {
    const { pid, candidates } = resolveMpDevtoolsWindows();
    let windowId = candidates[0]!.windowId;
    let bounds = candidates[0]!.bounds;
    for (let attempt = 0; attempt < 2; attempt++) {
      let state: Record<string, unknown> = {};
      let elements: CuaAxElement[] = [];
      for (const candidate of candidates) {
        const probe = cuaCall("get_window_state", {
          pid,
          window_id: candidate.windowId,
          query: "/|页面路径|Webview: pages/reviewer/index",
          tree_format: "elements",
          session: cuaSession,
        });
        const probeEls = Array.isArray(probe.elements) ? (probe.elements as CuaAxElement[]) : [];
        const probeDegraded = Array.isArray(probe.degraded) ? probe.degraded : [];
        state = probe;
        elements = probeEls;
        windowId = candidate.windowId;
        bounds = candidate.bounds;
        if (probeEls.length > 0 && !probeDegraded.includes("ax_window_unresolved")) break;
      }
      const slashEl = elements.find((e) => e.role === "AXStaticText" && (e.value === "/" || e.label === "/"));
      assert(slashEl, `Expected native wx.previewImage counter "/" in AX tree (index=${expectedIndexLabel}, attempt=${attempt})`);
      const webviewEl = elements.find(
        (e) =>
          e.role === "AXWebArea" &&
          String(e.description ?? e.label ?? "").includes("Webview: pages/reviewer/index") &&
          isRecord(e.frame) &&
          Number(e.frame.w) > 100 &&
          Number(e.frame.h) > 100,
      );
      const pathBarEl = elements.find((e) => e.role === "AXStaticText" && (e.value === "页面路径" || e.label === "页面路径") && isRecord(e.frame));
      const winBounds = isRecord(state.window_bounds)
        ? {
            x: Number(state.window_bounds.x),
            y: Number(state.window_bounds.y),
            width: Number(state.window_bounds.width),
            height: Number(state.window_bounds.height),
          }
        : bounds;
      const shotW = Number(state.screenshot_width);
      const shotH = Number(state.screenshot_height);
      assert(shotW > 0 && shotH > 0, "Missing screenshot dimensions from cua-driver get_window_state");

      let targetScreenX: number;
      let targetScreenY: number;
      if (webviewEl?.frame) {
        targetScreenX = webviewEl.frame.x + webviewEl.frame.w / 2;
        targetScreenY = webviewEl.frame.y + webviewEl.frame.h / 2;
      } else if (slashEl.frame) {
        targetScreenX = slashEl.frame.x + slashEl.frame.w / 2;
        const bottomY = pathBarEl?.frame ? pathBarEl.frame.y : winBounds.y + winBounds.height - 90;
        targetScreenY = (slashEl.frame.y + bottomY) / 2;
      } else {
        throw new Error("Could not compute simulator center coordinates from WeChat DevTools AX tree");
      }

      const px = Math.round(((targetScreenX - winBounds.x) / winBounds.width) * shotW);
      const py = Math.round(((targetScreenY - winBounds.y) / winBounds.height) * shotH);
      const captureId = String(state.capture_id ?? "");
      const uiTreeRevision = Number(state.ui_tree_revision ?? 0);
      assert(captureId && Number.isFinite(uiTreeRevision), "Missing capture_id or ui_tree_revision for cua-driver click");

      cuaCall("click", {
        pid,
        window_id: windowId,
        x: px,
        y: py,
        capture_id: captureId,
        ui_tree_revision: uiTreeRevision,
        delivery_mode: "background",
        session: cuaSession,
      });

      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        await sleep(250);
        const check = cuaCall("get_window_state", {
          pid,
          window_id: windowId,
          include_screenshot: false,
          query: "/",
          tree_format: "elements",
          session: cuaSession,
        });
        const checkEls = Array.isArray(check.elements) ? (check.elements as CuaAxElement[]) : [];
        if (!hasPreviewCounter(checkEls)) return;
      }
    }
    throw new Error(`ENV_BLOCKED_CUA_PREVIEW_DISMISS: wx.previewImage overlay (${expectedIndexLabel}/2) remained open`);
  };

  const clickMpNativeModalConfirmViaCua = async (confirmLabel: string): Promise<void> => {
    const { pid, windowId } = resolveMpDevtoolsWindow();
    const deadline = Date.now() + 5000;
    let token = "";
    while (Date.now() < deadline) {
      const state = cuaCall("get_window_state", {
        pid,
        window_id: windowId,
        include_screenshot: false,
        query: confirmLabel,
        tree_format: "elements",
        session: cuaSession,
      });
      const elements = Array.isArray(state.elements) ? (state.elements as CuaAxElement[]) : [];
      const target = elements.find(
        (e) =>
          (e.role === "AXLink" || e.role === "AXButton") &&
          (e.label === confirmLabel || e.description === confirmLabel) &&
          Array.isArray(e.actions) &&
          e.actions.includes("AXPress") &&
          typeof e.element_token === "string",
      );
      if (target?.element_token) {
        token = target.element_token;
        break;
      }
      await sleep(250);
    }
    assert(token, `ENV_BLOCKED_CUA_MODAL_BUTTON: Native wx.showModal button "${confirmLabel}" not found`);
    cuaCall("click", { element_token: token, delivery_mode: "background", session: cuaSession });
  };

  const shotMp = (name: string): string => {
    const fp = path.join(outDir, name);
    const res = ideObj("simulator_screenshot", ["--project", WEAVER_PROJ, "--path", fp]);
    screenshots.push(name);
    console.log(`[shot:mp] ${name} (${String(res.imageWidth)}x${String(res.imageHeight)})`);
    return fp;
  };

  const waitForAppReady = async (timeoutMs = 20_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    let lastErr = "";
    while (Date.now() < deadline) {
      try {
        const ok = evalFn("function() { const a = typeof getApp === 'function' ? getApp() : null; return Boolean(a && a.globalData); }");
        if (ok) return;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
      await sleep(400);
    }
    throw new Error(`ENV_BLOCKED_WECHATIDE_APP_READY: Timed out waiting for mp-weaver getApp().globalData (${lastErr})`);
  };

  const readMpRealNowMs = (): number => {
    const now = Number(evalFn("function() { return Date.now(); }"));
    assert(Number.isFinite(now) && now > 0, `readMpRealNowMs returned invalid timestamp: ${now}`);
    return now;
  };

  const wireWeaver = (openid: string, apiBase: string, clearReviewer = false) => {
    const fn = `function() {
      var a = getApp();
      a.globalData.localDev = { enabled: true, apiUrl: ${JSON.stringify(`${apiBase}/wxtz-api`)}, devOrigin: ${JSON.stringify(apiBase)}, openid: ${JSON.stringify(openid)} };
      Object.assign(a.globalData, { _dashboardCache: null, _dashboardInFlight: null, cachedPackages: null, cachedPackagesAt: 0 });
      try { wx.setStorageSync("wxtz_local_openid_v1", ${JSON.stringify(openid)}); } catch (err) { console.warn("[wireWeaver] setStorageSync failed:", err); }
      ${clearReviewer ? 'a.globalData.reviewerSession = null; try { wx.removeStorageSync("wxtz_reviewer_session"); wx.removeStorageSync("wxtz_reviewer_session_v1"); } catch (err) { console.warn("[wireWeaver] removeStorageSync failed:", err); }' : ""}
      return a.globalData.localDev;
    }`;
    return evalFn(fn);
  };

  const installRealPreviewSpy = (): boolean =>
    Boolean(
      evalFn(`function() {
        var a = getApp();
        var state = { isMocked: false, callCount: 0, successCount: 0, failCount: 0, calls: [] };
        a.globalData.__v2PreviewSpy = state;
        if (!a.globalData.__v2OrigPreviewImage) a.globalData.__v2OrigPreviewImage = wx.previewImage;
        var orig = a.globalData.__v2OrigPreviewImage;
        var wrapped = function(opts) {
          var o = opts || {};
          state.callCount += 1;
          state.calls.push({ current: String(o.current || ""), urls: Array.isArray(o.urls) ? o.urls.map(String) : [] });
          var userSuccess = o.success;
          var userFail = o.fail;
          return orig.call(wx, Object.assign({}, o, {
            success: function(res) { state.successCount += 1; if (typeof userSuccess === "function") userSuccess(res); },
            fail: function(err) { state.failCount += 1; if (typeof userFail === "function") userFail(err); }
          }));
        };
        try { Object.defineProperty(wx, "previewImage", { value: wrapped, configurable: true, writable: true }); }
        catch (_e) { wx.previewImage = wrapped; }
        return true;
      }`),
    );

  const readPreviewSpy = (): unknown => evalFn("function() { var a = getApp(); return a && a.globalData ? a.globalData.__v2PreviewSpy : null; }");

  const installRealModalSpy = (): boolean =>
    Boolean(
      evalFn(`function() {
        var a = getApp();
        var state = { isMocked: false, callCount: 0, confirmCount: 0, cancelCount: 0, titles: [] };
        a.globalData.__v2ModalSpy = state;
        if (!a.globalData.__v2OrigShowModal) a.globalData.__v2OrigShowModal = wx.showModal;
        var orig = a.globalData.__v2OrigShowModal;
        var wrapped = function(opts) {
          var o = opts || {};
          state.callCount += 1;
          state.titles.push(String(o.title || ""));
          var userSuccess = o.success;
          return orig.call(wx, Object.assign({}, o, {
            success: function(res) {
              if (res && res.confirm) state.confirmCount += 1;
              if (res && res.cancel) state.cancelCount += 1;
              if (typeof userSuccess === "function") userSuccess(res);
            }
          }));
        };
        try { Object.defineProperty(wx, "showModal", { value: wrapped, configurable: true, writable: true }); }
        catch (_e) { wx.showModal = wrapped; }
        return true;
      }`),
    );

  const readModalSpy = (): unknown => evalFn("function() { var a = getApp(); return a && a.globalData ? a.globalData.__v2ModalSpy : null; }");

  const stageDistinctSealPngInMp = (pngBase64: string): string => {
    const fp = String(
      evalFn(`function() {
        var fsm = wx.getFileSystemManager();
        var filePath = wx.env.USER_DATA_PATH + "/seal-photo-v2.png";
        fsm.writeFileSync(filePath, ${JSON.stringify(pngBase64)}, "base64");
        return filePath;
      }`) ?? "",
    );
    assert(fp.endsWith("/seal-photo-v2.png"), `Failed to stage seal PNG in MP USER_DATA_PATH: ${fp}`);
    return fp;
  };

  const waitForData = async <T = unknown>(
    dataPath: string,
    predicate: (v: unknown) => boolean,
    wOpts: { timeoutMs?: number; pollMs?: number; label?: string } = {},
  ): Promise<T> => {
    const timeoutMs = wOpts.timeoutMs ?? 12_000;
    const pollMs = wOpts.pollMs ?? 300;
    const deadline = Date.now() + timeoutMs;
    let last: unknown;
    while (Date.now() < deadline) {
      try {
        last = getData(dataPath);
        if (predicate(last)) return last as T;
      } catch (err) {
        last = err instanceof Error ? err.message : String(err);
      }
      await sleep(pollMs);
    }
    throw new Error(`waitForData timeout (${wOpts.label ?? dataPath}): last=${JSON.stringify(last)?.slice(0, 400)}`);
  };

  const waitForRoute = async (expectedRoute: string, timeoutMs = 10_000): Promise<string> => {
    const deadline = Date.now() + timeoutMs;
    let last = "";
    while (Date.now() < deadline) {
      try {
        const info = runtimeInfo();
        const cur = isRecord(info.currentPage) ? info.currentPage : {};
        last = String(cur.path ?? info.pagePath ?? info.path ?? info.route ?? "");
        if (last.includes(expectedRoute)) return last;
      } catch (err) {
        last = err instanceof Error ? err.message : String(err);
      }
      await sleep(300);
    }
    throw new Error(`waitForRoute timeout (expected ${expectedRoute}, got ${last})`);
  };

  const enterHiddenReviewerLogin = async (): Promise<void> => {
    let targetRect: { left: number; top: number; width: number; height: number } | undefined;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const rects = queryBoundingRects(".version-text");
      if (rects[0] && rects[0].width > 0 && rects[0].height > 0) {
        targetRect = rects[0];
        break;
      }
      await sleep(250);
    }
    assert(targetRect, "Missing .version-text bounding rect on pages/about/index");
    const x = String(Math.round(targetRect.left + targetRect.width / 2));
    const y = String(Math.round(targetRect.top + targetRect.height / 2));
    for (let burst = 0; burst < 2; burst++) {
      for (let t = 0; t < 5; t++) {
        ideObj("automation_element_action", ["--project", WEAVER_PROJ, "--action", "tap", "--x", x, "--y", y]);
      }
      try {
        await waitForRoute("pages/reviewer-login/index", burst === 0 ? 3000 : 8000);
        return;
      } catch (err) {
        if (burst === 1) throw err;
      }
    }
  };

  const disconnectMpTeardown = (): void => {
    restoreAllWx();
    try {
      evalFn(`function() {
        var a = typeof getApp === 'function' ? getApp() : null;
        if (a && a.globalData) {
          a.globalData.localDev = { enabled: false };
          if (a.globalData.__v2OrigPreviewImage) {
            try { Object.defineProperty(wx, "previewImage", { value: a.globalData.__v2OrigPreviewImage, configurable: true, writable: true }); }
            catch (_e) { try { wx.previewImage = a.globalData.__v2OrigPreviewImage; } catch (err2) { console.warn("[teardown] restore previewImage failed:", err2); } }
            delete a.globalData.__v2OrigPreviewImage;
          }
          delete a.globalData.__v2PreviewSpy;
          if (a.globalData.__v2OrigShowModal) {
            try { Object.defineProperty(wx, "showModal", { value: a.globalData.__v2OrigShowModal, configurable: true, writable: true }); }
            catch (_e) { try { wx.showModal = a.globalData.__v2OrigShowModal; } catch (err2) { console.warn("[teardown] restore showModal failed:", err2); } }
            delete a.globalData.__v2OrigShowModal;
          }
          delete a.globalData.__v2ModalSpy;
          a.globalData.reviewerSession = null;
        }
        try { wx.removeStorageSync("wxtz_local_openid_v1"); } catch (err) { console.warn("[teardown] remove local_openid failed:", err); }
        try { wx.removeStorageSync("wxtz_reviewer_session"); wx.removeStorageSync("wxtz_reviewer_session_v1"); } catch (err) { console.warn("[teardown] remove reviewer_session failed:", err); }
        return true;
      }`);
    } catch (err) {
      console.warn("[cleanup] disconnectMpTeardown ignored:", err instanceof Error ? err.message : String(err));
    }
    try {
      cuaCall("end_session", { session: cuaSession });
    } catch (err) {
      console.warn("[cleanup] cua end_session ignored:", err instanceof Error ? err.message : String(err));
    }
  };

  return {
    ideRaw,
    ideObj,
    nav,
    tapRaw,
    getData,
    evalFn,
    findWorkingSelector,
    queryBoundingRects,
    tapSlotted,
    inputFormField,
    mockWx,
    shotMp,
    waitForAppReady,
    readMpRealNowMs,
    wireWeaver,
    installRealPreviewSpy,
    readPreviewSpy,
    installRealModalSpy,
    readModalSpy,
    stageDistinctSealPngInMp,
    waitForData,
    waitForRoute,
    enterHiddenReviewerLogin,
    dismissMpPreviewOverlayViaCua,
    clickMpNativeModalConfirmViaCua,
    disconnectMpTeardown,
  };
}

export type MpDriver = ReturnType<typeof createMpDriver>;

export interface VerifiedReconcileWaveResult {
  preAuditLen: number;
  postAuditLen: number;
  preTwinAuditLen: number;
  postTwinAuditLen: number;
  wsBody: Record<string, unknown>;
  toastText: string;
  newAudits: Array<Record<string, unknown>>;
  logisticsAudit: Record<string, unknown>;
  billAudit: Record<string, unknown>;
  snap: PersistedDbSnapshot;
}

export interface RunnerContext {
  runId: string;
  outDir: string;
  extOrderId: string;
  startClockMs: number;
  adminUrl: string;
  twinOrigin: string;
  cloudOrigin: string;
  adminEgoSpace: string;
  cloudDataDir: string;
  cloud: IsolatedServerHandle;
  w1: SimWeaverSpec;
  bagCode: string;
  mp: MpDriver;
  screenshots: string[];
  stepRecords: StepRecord[];
  mpConsoleRawCaptures: unknown[];
  requiredConsoleMarkers: string[];
  alertWebhook: Awaited<ReturnType<typeof startMockAlertWebhookServer>>;
  twinProc: ChildProcess | null;
  wsProc: ChildProcess | null;
  setStep: (label: string) => void;
  markPassed: (rec: StepRecord) => void;
  cloudInvoke: <T = Record<string, unknown>>(
    action: string,
    payload?: Record<string, unknown>,
    o?: { app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; skipAdminToken?: boolean },
  ) => Promise<T>;
  cloudDevCron: (action: string) => Promise<Record<string, unknown>>;
  wsApi: <T = Record<string, unknown>>(method: "GET" | "POST", routePath: string, body?: Record<string, unknown>) => ReturnType<typeof fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>>;
  chaosPost: (subpath: string, body?: unknown) => Promise<unknown>;
  chaosState: () => Promise<ChaosState>;
  getCloudNowMs: () => Promise<number>;
  advanceUnifiedClock: (advanceMs: number, label: string) => Promise<{ nowUtcMs: number; offsetMs: number; crons: Record<string, unknown> }>;
  runAdminEgo: <T = Record<string, unknown>>(body: string, timeoutMs?: number) => Promise<T>;
  runVerifiedAdminReconcileWave: (label: string, screenshotName?: string) => Promise<VerifiedReconcileWaveResult>;
  waitMpCacheExpiry: () => Promise<void>;
  touchMpFetch: () => void;
  targetOrderId: string;
  pkgId: string;
  reviewId: string;
  bookedTrackingNo: string;
  bookedDeliverySec: number;
  bookedCloudUpdatedAtMs: number;
  sealedCloudUpdatedAtMs: number;
  labelVerifiedAtMs: number;
  collectSec: number;
  signSec: number;
  batchId: string;
  clockSamplingDeltaMs: number;
  step9AuditLen: number;
  coreFulfillmentPassed: boolean;
  checkedRemainMin: number;
  step6EtaText: string;
  step8EtaText: string;
  threePhotoAudit: { frontSha: string; sideSha: string; sealSha: string; sizes: [number, number, number] } | null;
  previewAudit: { spy: unknown; shotHashes: [string, string, string]; closedShotHash: string } | null;
  modalAudit: ModalSpySnapshot | null;
  freightAudit: { twinNetFreightFen: number; shipmentShippingCostFen: number; ledgerShipNetFen: number } | null;
  step10Summary: { preAuditLen: number; postAuditLen: number; logisticsAuditSummary: unknown; positiveLogisticsAuditSummary: unknown } | null;
  bankReceiptSummary: { rawCsvSha256: string; negativeControls: Record<string, string>; liveReceiptOutcome: unknown } | null;
  clockSummary: Record<string, number | string>;
  finalLedgerAudit: unknown;
  finalDailyReconcile: unknown;
  workstationAlertDeliveryFailed: boolean;
  seedReturnedFen: number;
  bankTxnNo: string;
}

export function createAdminEgoRunner(egoEnv: NodeJS.ProcessEnv) {
  return async function runAdminEgo<T = Record<string, unknown>>(body: string, timeoutMs = 90_000): Promise<T> {
    const helper = `
      const openManualMenu = async (page) => {
        for (let attempt = 0; attempt < 3; attempt++) {
          await page.waitForFunction(() => !document.querySelector("#btnWsStopNow"), undefined, { timeout: 10000 }).catch((err) => { console.warn("[openManualMenu] stop button wait timed out:", err?.message || err); });
          await page.click("#btnManualMenu");
          const opened = await page.waitForFunction(() => {
            const p = document.querySelector("#manualMenuPopover");
            return Boolean(p && !p.hidden);
          }, undefined, { timeout: 1500 }).then(() => true).catch(() => false);
          if (opened) return;
        }
        throw new Error("Failed to open #manualMenuPopover after 3 clicks");
      };
    `;
    const res = await runEgoBrowserScript<T>(`const fs = await import("node:fs");\n${helper}\n${body}`, {
      childEnv: egoEnv,
      timeoutMs,
    });
    if (!res.ok || !res.data) {
      throw new Error(`Admin ego-browser step failed: ${res.err ?? "empty result"}`);
    }
    return res.data;
  };
}

export function createReconcileWaveHelper(params: {
  outDir: string;
  adminEgoSpace: string;
  screenshots: string[];
  getCloud: () => IsolatedServerHandle;
  chaosState: () => Promise<ChaosState>;
  wsApi: RunnerContext["wsApi"];
  runAdminEgo: RunnerContext["runAdminEgo"];
}) {
  return async function runVerifiedAdminReconcileWave(label: string, screenshotName?: string): Promise<VerifiedReconcileWaveResult> {
    const cloud = params.getCloud();
    const preSnap = readDbSnapshot(cloud.dbFile);
    const preAuditLen = (preSnap.collections.auditLog ?? []).length;
    const preTwin = await params.chaosState();
    const preTwinAuditLen = preTwin.auditLog.length;

    const uiRes = await params.runAdminEgo<{ perfSummary: { recCount: number; durationMs: number; responseStatus: number; toastText: string } }>(`
      const task = await useTaskSpace(${JSON.stringify(params.adminEgoSpace)});
      const page = task.page("p1");
      const prePerf = await page.evaluate(() => {
        const entries = performance.getEntriesByType("resource");
        const recs = entries.filter((e) => e.name.includes("/api/workstation/reconcile"));
        const apis = entries.filter((e) => e.name.includes("/wxtz-api"));
        return { recCount: recs.length, lastRecEnd: recs.length ? recs[recs.length - 1].responseEnd : 0, apiCount: apis.length };
      });
      await openManualMenu(page);
      await page.click('#manualMenuPopover button[data-wave="reconcile"]');
      await page.waitForFunction(
        (pre) => {
          const entries = performance.getEntriesByType("resource");
          const recs = entries.filter((e) => e.name.includes("/api/workstation/reconcile"));
          const apis = entries.filter((e) => e.name.includes("/wxtz-api"));
          const lastRec = recs.length ? recs[recs.length - 1] : null;
          const lastApi = apis.length ? apis[apis.length - 1] : null;
          const toastOk = Boolean(document.querySelector("#toast.show")) &&
            (document.querySelector("#toastText")?.textContent || "").includes("包裹与运费对账完成");
          return recs.length > pre.recCount && Boolean(lastRec && lastRec.responseEnd > pre.lastRecEnd) &&
            apis.length > pre.apiCount && Boolean(lastApi && lastApi.responseEnd > 0) && toastOk;
        },
        prePerf,
        { timeout: 60000 },
      );
      const perfSummary = await page.evaluate(() => {
        const recs = performance.getEntriesByType("resource").filter((e) => e.name.includes("/api/workstation/reconcile"));
        const last = recs[recs.length - 1];
        return {
          recCount: recs.length,
          durationMs: last ? Math.round(last.duration) : 0,
          responseStatus: last && "responseStatus" in last ? Number(last.responseStatus) : 200,
          toastText: document.querySelector("#toastText")?.textContent?.trim() || "",
        };
      });
      await page.waitForTimeout(300);
      ${screenshotName ? `await page.screenshot({ path: ${JSON.stringify(path.join(params.outDir, screenshotName))} });` : ""}
      fs.writeFileSync(OUT_FILE, JSON.stringify({ perfSummary }), "utf8");
    `, 90_000);
    if (screenshotName) params.screenshots.push(screenshotName);
    assert(
      uiRes.perfSummary.responseStatus === 200 || uiRes.perfSummary.responseStatus === 0,
      `${label}: unexpected /api/workstation/reconcile responseStatus=${uiRes.perfSummary.responseStatus}`,
    );

    const postAuditState = await waitForCondition(async () => {
      const snap = readDbSnapshot(cloud.dbFile);
      const newAudits = (snap.collections.auditLog ?? []).slice(preAuditLen);
      const logisticsAudit = newAudits.find((e) => e.action === "importDouyinLogistics");
      const billAudit = newAudits.find((e) => e.action === "reconcileDouyinShippingBills");
      return logisticsAudit && billAudit ? { snap, newAudits, logisticsAudit, billAudit } : null;
    }, { timeoutMs: 10_000, pollMs: 150, label: `${label}: new importDouyinLogistics + reconcileDouyinShippingBills audits` });

    const postTwin = await params.chaosState();
    assert(postTwin.auditLog.length > preTwinAuditLen, `${label}: Twin auditLog did not advance`);
    const wsStat = await params.wsApi<Record<string, unknown>>("GET", "/api/workstation/status");
    assert(wsStat.ok && wsStat.json.ok, `${label}: GET /api/workstation/status failed: ${wsStat.rawText}`);
    return {
      preAuditLen,
      postAuditLen: (postAuditState.snap.collections.auditLog ?? []).length,
      preTwinAuditLen,
      postTwinAuditLen: postTwin.auditLog.length,
      wsBody: {
        ok: true,
        perfSummary: uiRes.perfSummary,
        lastReconcile: (wsStat.json.data as Record<string, unknown> | undefined)?.lastReconcile ?? null,
      },
      toastText: uiRes.perfSummary.toastText,
      newAudits: postAuditState.newAudits,
      logisticsAudit: postAuditState.logisticsAudit,
      billAudit: postAuditState.billAudit,
      snap: postAuditState.snap,
    };
  };
}

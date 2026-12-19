import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  startDoudianDigitalTwin,
  type CarrierQuoteConfig,
  type DigitalTwinChaosConfig,
  type DigitalTwinHandle,
  type DigitalTwinOptions,
  type ExportGateChaosConfig,
  type Snapshot2AmbushConfig,
  type TwinAddress,
  type TwinAftersale,
  type TwinAuditEntry,
  type TwinOrder,
  type TwinParcel,
  type TwinProduct,
  type TwinShippingBill,
  type TwinStockUpdateRecord,
  type TwinSubmittedOnlinePost,
} from "../doudianDigitalTwin.ts";
import {
  REPO_ROOT,
  buildIsolatedEnv,
  createRingLogger,
  fetchJson,
  startIsolatedServer,
  terminateProcess,
  waitForHealth,
  type HttpJsonResult,
  type IsolatedServerHandle,
} from "./cloudSim.ts";
import { SIM_STYLES, yesterdayDaytimeCstMs, type SimWeaverSpec } from "./twinFixtures.ts";

const DEFAULT_EGO_BIN = path.join(os.homedir(), ".local", "bin", "ego-browser");

export function resolveEgoBin(): string {
  const fromEnv = process.env.WXTZ_EGO_BROWSER_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  if (fs.existsSync(DEFAULT_EGO_BIN)) return DEFAULT_EGO_BIN;
  return "ego-browser";
}

export interface ScenarioResult {
  id: string;
  name: string;
  ok: boolean;
  ms: number;
  metrics: Record<string, unknown>;
  error?: string;
}

export interface ChaosState {
  submittedOnlinePosts: TwinSubmittedOnlinePost[];
  cancelledTrackingNos: string[];
  stockUpdates: TwinStockUpdateRecord[];
  auditLog: TwinAuditEntry[];
  wsClientsCount: number;
  csrfToken: string;
  captchaTriggeredCount: number;
  pageGotoCount: number;
  chaosConfig: DigitalTwinChaosConfig;
}

export type ChaosConfigPatch = Partial<{
  captchaOnPath: string | null;
  captchaSolved: boolean;
  captchaBodyOnly: boolean;
  authExpired: boolean;
  authFailureMode: "code_10008" | "redirect_302" | "html_200" | "http_401";
  csrfRotateOnce: boolean;
  snapshot2Ambush: Snapshot2AmbushConfig | null;
  stockBehavior: "ok" | "async_30001" | "rate_limit_400012";
  exportGate: ExportGateChaosConfig | null;
  dirtyExportFixtures: boolean;
  parcelDelayBeforeVisible: number;
  autoCombine: boolean;
  addAddressBlock: boolean;
  carrierQuotes: Record<string, CarrierQuoteConfig> | null;
  carrierPromiseNotices: string[];
  bookingFailOrderIds: string[];
  failDeliverOrderIds: string[];
  duplicateAddressWeaverNo: string | null;
  extraDummyAddressCount: number;
  partialSubmitFailOrderIds: string[];
  carrierMatchNoticeByOrderId: Record<string, string> | null;
  sendcheckWarningByOrderId: Record<string, string> | null;
  rpcErrorOnPath: string | null;
}>;

export interface WorkstationStatusPayload {
  running: boolean;
  phase: string;
  currentTaskText: string;
  riskPaused?: { kind: "captcha" | "auth_expired"; reason: string; pausedAt: number; exportPageUrl?: string };
  frontierStatus?: {
    installed: boolean;
    wsReadyState: number | null;
    lastEventAt?: number;
    recentEvents: Array<{ id: string; ts: number; kind: string; summary: string; rawType?: string; todoNum?: number; taskId?: string }>;
  };
  lastHotFolderScan?: {
    scannedFiles: number;
    skippedDuplicateFiles: number;
    ingestedFiles: Array<{ fileName: string; sha256: string; kind: string; rowCount: number }>;
    deferredUnpairedOrders: Array<{ fileName: string; sha256: string; rowCount: number; reason: string }>;
    errors: string[];
    committedOrders: number;
    committedRefunds: number;
    committedLogistics: number;
    committedBills: number;
  };
  lastOrderPull?: {
    ordersCount: number;
    aftersalesCount: number;
    captureMetrics?: { deltaProbeShortCircuited?: boolean; durationMs?: number };
  };
  exceptions: Array<{ id: string; kind: string; severity: string; title: string; detail: string; externalOrderId?: string }>;
  recentLogs: Array<{ ts: number; level: string; text: string }>;
}

export interface CloudProxyRule {
  action: string;
  statusCode?: number;
  once?: boolean;
  destroySocket?: boolean;
  match?: (body: Record<string, unknown>, hitNumber: number) => boolean;
  onHit?: (body: Record<string, unknown>, hitNumber: number) => Promise<void> | void;
  responseBody?: Record<string, unknown>;
}

export interface CloudProxyController {
  port: number;
  url: string;
  armIntercept: (opts: { action: string; onHit: (body: Record<string, unknown>) => Promise<void> | void }) => void;
  armRule: (rule: CloudProxyRule) => void;
  disarm: () => void;
  getActionHitCount: (action: string) => number;
  resetCounts: () => void;
  close: () => Promise<void>;
}

export function startCloudProxy(targetOrigin: string): Promise<CloudProxyController> {
  let activeRule: (CloudProxyRule & { fired: boolean }) | null = null;
  const hitCounts = new Map<string, number>();

  const server = http.createServer((req, res) => {
    void (async () => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const rawBody = Buffer.concat(chunks);
      let parsedBody: Record<string, unknown> | null = null;
      if (rawBody.length > 0 && req.method === "POST") {
        try {
          const p = JSON.parse(rawBody.toString("utf8")) as unknown;
          if (p && typeof p === "object" && !Array.isArray(p)) parsedBody = p as Record<string, unknown>;
        } catch {}
      }

      const action = typeof parsedBody?.action === "string" ? parsedBody.action : "";
      if (action && req.method === "POST" && (req.url ?? "").startsWith("/wxtz-api")) {
        const nextCount = (hitCounts.get(action) ?? 0) + 1;
        hitCounts.set(action, nextCount);
        if (
          activeRule &&
          (!activeRule.once || !activeRule.fired) &&
          activeRule.action === action &&
          (!activeRule.match || activeRule.match(parsedBody!, nextCount))
        ) {
          activeRule.fired = true;
          if (activeRule.onHit) await Promise.resolve(activeRule.onHit(parsedBody!, nextCount));
          if (activeRule.destroySocket) {
            try { req.socket?.destroy(); } catch {}
            return;
          }
          const code = activeRule.statusCode ?? 500;
          const respJson = JSON.stringify(
            activeRule.responseBody ?? { ok: false, code: "INTERNAL_ERROR", message: `Simulated cloud proxy HTTP ${code} on ${action} (hit #${nextCount})` },
          );
          res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(Buffer.byteLength(respJson)) });
          res.end(respJson);
          return;
        }
      }

      const fwdHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === "host" || k.toLowerCase() === "content-length") continue;
        if (typeof v === "string") fwdHeaders[k] = v;
        else if (Array.isArray(v)) fwdHeaders[k] = v.join(", ");
      }
      const upstream = await fetch(`${targetOrigin}${req.url ?? "/"}`, {
        method: req.method ?? "GET",
        headers: fwdHeaders,
        ...(req.method !== "GET" && req.method !== "HEAD" ? { body: rawBody } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      const respBuf = Buffer.from(await upstream.arrayBuffer());
      const outHeaders: Record<string, string> = {};
      upstream.headers.forEach((v, k) => {
        if (k.toLowerCase() === "transfer-encoding" || k.toLowerCase() === "content-encoding") return;
        outHeaders[k] = v;
      });
      outHeaders["content-length"] = String(respBuf.length);
      res.writeHead(upstream.status, outHeaders);
      res.end(respBuf);
    } catch (err) {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      }
    }
    })();
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object") return reject(new Error("Cloud proxy failed to bind ephemeral port"));
      resolve({
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}/wxtz-api`,
        armIntercept: ({ action, onHit }) => {
          activeRule = { action, once: true, destroySocket: true, onHit: (b) => onHit(b), fired: false };
        },
        armRule: (rule) => { activeRule = { ...rule, fired: false }; },
        disarm: () => { activeRule = null; },
        getActionHitCount: (action) => hitCounts.get(action) ?? 0,
        resetCounts: () => { hitCounts.clear(); },
        close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
      });
    });
  });
}

export function runEgoBrowserScript<T>(
  scriptBody: string,
  opts: { childEnv: NodeJS.ProcessEnv; sessionId?: string; timeoutMs?: number },
): Promise<{ ok: boolean; data?: T; err?: string }> {
  const egoBin = resolveEgoBin();
  const outFile = path.join(os.tmpdir(), `wxtz-ego-out-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`);
  const wrapped = `;{\nconst OUT_FILE = ${JSON.stringify(outFile)};\n${scriptBody}\n}\n`;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const args = opts.sessionId
    ? ["nodejs", "--session", opts.sessionId, "--timeout-ms", String(Math.max(5000, timeoutMs - 3000))]
    : ["nodejs"];
  return new Promise((resolve) => {
    const child = spawn(egoBin, args, { stdio: ["pipe", "pipe", "pipe"], env: opts.childEnv });
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      try { fs.rmSync(outFile, { force: true }); } catch {}
      resolve({ ok: false, err: "ego script timeout" });
    }, timeoutMs);
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(timer);
      try { fs.rmSync(outFile, { force: true }); } catch {}
      resolve({ ok: false, err: err.message });
    });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        if (fs.existsSync(outFile)) {
          const data = JSON.parse(fs.readFileSync(outFile, "utf8")) as T;
          fs.rmSync(outFile, { force: true });
          resolve({ ok: true, data });
          return;
        }
      } catch (err) {
        try { fs.rmSync(outFile, { force: true }); } catch {}
        resolve({ ok: false, err: err instanceof Error ? err.message : String(err) });
        return;
      }
      resolve({ ok: false, err: stderr.trim().slice(0, 400) || "no output file" });
    });
    child.stdin.end(wrapped, "utf8");
  });
}

export async function closeDedicatedEgoSpace(
  spaceName: string,
  sessionId?: string,
  childEnv: NodeJS.ProcessEnv = buildIsolatedEnv(process.env),
): Promise<{ closed: boolean; remainingMatches: number; detail: string }> {
  if (sessionId) {
    await runEgoBrowserScript(
      `const fs = await import("node:fs");
const cached = globalThis.__wxtzSessions?.[${JSON.stringify(spaceName)}];
if (cached?.task) { try { await cached.task.finish({ keep: [] }); } catch {} delete globalThis.__wxtzSessions[${JSON.stringify(spaceName)}]; }
fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");`,
      { childEnv, sessionId, timeoutMs: 15_000 },
    );
  }
  const res = await runEgoBrowserScript<{ ok: boolean; remainingMatches: number }>(
    `const fs = await import("node:fs");
const NAME = ${JSON.stringify(spaceName)};
for (const s of await listTaskSpaces()) {
  if (s.name !== NAME) continue;
  try {
    const t = s.ownership === "user" ? await claimTaskSpace(s.id) : s.ownership === "agentDelegatedToUser" ? await takeOverTaskSpace(s.id) : await taskSpace(s.id);
    await t.finish({ keep: [] });
  } catch {}
}
const remainingMatches = (await listTaskSpaces()).filter((s) => s.name === NAME).length;
fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: remainingMatches === 0, remainingMatches }), "utf8");`,
    { childEnv, timeoutMs: 15_000 },
  );
  const ok = Boolean(res.ok && res.data?.ok);
  const rem = res.data?.remainingMatches ?? -1;
  return {
    closed: ok,
    remainingMatches: rem,
    detail: ok ? `Closed and verified 0 remaining '${spaceName}' task spaces` : `Cleanup warning (${res.err ?? `remaining=${rem}`})`,
  };
}

export interface TwinStackOptions {
  tag: string;
  twinPort: number;
  cloudPort: number;
  workstationPort: number;
  egoSpaceName: string;
  egoSessionId: string;
  adminPasscode: string;
  operatorId: string;
  twinOptions?: Partial<DigitalTwinOptions>;
  useCloudProxy?: boolean;
  startWorkstation?: boolean;
  workstationConfigOverrides?: Record<string, unknown>;
}

export interface TwinStackHandle {
  tmpDir: string;
  cloudDataDir: string;
  cloudDbFile: string;
  hotFolderDir: string;
  wsStatePath: string;
  wsQueuePath: string;
  wsWalPath: string;
  wsOverridePath: string;
  wsToken: string;
  wsOrigin: string;
  cloudOrigin: string;
  cloudProxyUrl: string;
  adminToken: string;
  twin: DigitalTwinHandle;
  cloud: IsolatedServerHandle;
  cloudProxy: CloudProxyController | null;
  wsProc: ChildProcess | null;
  wsLogs: string[];
  cloudLogs: string[];
  results: ScenarioResult[];
  lastEgoCleanup: { closed: boolean; remainingMatches: number; detail: string };
  cloudInvokeRaw: <T = Record<string, unknown>>(
    action: string,
    payload?: Record<string, unknown>,
    opts?: { app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; nowUtcMs?: number; skipAdminToken?: boolean; extraHeaders?: Record<string, string> },
  ) => Promise<HttpJsonResult<{ ok: boolean; data?: T; code?: string; message?: string }>>;
  cloudInvoke: <T = Record<string, unknown>>(
    action: string,
    payload?: Record<string, unknown>,
    opts?: { app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; nowUtcMs?: number },
  ) => Promise<T>;
  cloudDevCron: (action: string) => Promise<Record<string, unknown>>;
  cloudLoginFreshAdmin: () => Promise<string>;
  cleanupCloudOrders: (externalOrderIds: readonly string[], reason: string) => Promise<void>;
  wsApi: <T = Record<string, unknown>>(
    method: "GET" | "POST",
    routePath: string,
    body?: Record<string, unknown>,
    opts?: number | { timeoutMs?: number; token?: string | null; origin?: string },
  ) => Promise<HttpJsonResult<{ ok: boolean; data?: T; code?: string; message?: string }>>;
  wsStatus: () => Promise<WorkstationStatusPayload>;
  spawnWorkstationProcess: (extraConfig?: Record<string, unknown>) => Promise<ChildProcess>;
  chaosReset: () => Promise<void>;
  chaosSeed: (payload: { mode?: "replace" | "merge"; orders?: TwinOrder[]; aftersales?: TwinAftersale[]; parcels?: TwinParcel[]; products?: TwinProduct[]; addresses?: TwinAddress[]; shippingBills?: TwinShippingBill[] }) => Promise<void>;
  chaosConfig: (patch: ChaosConfigPatch) => Promise<void>;
  chaosCaptchaSolve: () => Promise<void>;
  chaosWsPush: (body: Record<string, unknown>) => Promise<{ ok: boolean; clients?: number; disconnected?: number }>;
  chaosState: () => Promise<ChaosState>;
  seedMomoStyleAndBind: () => Promise<void>;
  seedWeavers: (weavers: SimWeaverSpec[], opts?: { dailyCapacityMin?: number; stickerQty?: number }) => Promise<void>;
  createReadyToShipPackageForWeaver: (
    allWeavers: readonly SimWeaverSpec[],
    params: { targetWeaver: SimWeaverSpec; externalOrderId: string; skuCode?: string; paidFen?: number; province?: string; city?: string; buyerName?: string; buyerPhone?: string },
  ) => Promise<{ packageId: string; bagCode: string }>;
  runScenario: (id: string, name: string, fn: () => Promise<Record<string, unknown>>) => Promise<boolean>;
  cleanup: () => Promise<void>;
}

export async function bootstrapTwinStack(opts: TwinStackOptions): Promise<TwinStackHandle> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-${opts.tag}-`));
  const cloudDataDir = path.join(tmpDir, "cloud-data");
  const hotFolderDir = path.join(tmpDir, "hot-folder");
  const wsStatePath = path.join(tmpDir, "workstation-state.json");
  const wsQueuePath = path.join(tmpDir, "workstation-queue.json");
  const wsWalPath = path.join(tmpDir, "dispatch-wal.json");
  const wsOverridePath = path.join(tmpDir, "locators.override.json");
  fs.mkdirSync(cloudDataDir, { recursive: true });
  fs.mkdirSync(hotFolderDir, { recursive: true });

  const wsToken = `${opts.tag}_tok_${crypto.randomBytes(12).toString("hex")}`;
  const wsOrigin = `http://127.0.0.1:${opts.workstationPort}`;
  const wsRing = createRingLogger(200);
  const results: ScenarioResult[] = [];

  console.log(`[bootstrap] Starting Local Doudian Digital Twin on 127.0.0.1:${opts.twinPort}...`);
  const twin = await startDoudianDigitalTwin({ host: "127.0.0.1", port: opts.twinPort, strictCsrfValidation: true, ...(opts.twinOptions ?? {}) });

  console.log(`[bootstrap] Starting isolated cloud dev-server on 127.0.0.1:${opts.cloudPort}...`);
  const cloud = await startIsolatedServer({
    host: "127.0.0.1",
    port: opts.cloudPort,
    dataDir: cloudDataDir,
    runId: opts.tag,
    passcode: opts.adminPasscode,
    envOverrides: {
      WXTZ_ADMIN_JWT_SECRET: `wxtz-${opts.tag}-jwt-secret-2026-min32chars`,
      WXTZ_BANK_CRYPTO_KEY: `wxtz-${opts.tag}-bank-key-2026-min32chars`,
      WXTZ_INTERNAL_KEY: `wxtz-${opts.tag}-internal-key-2026`,
      WXTZ_OVERRIDE_PATH: wsOverridePath,
      WXTZ_WORKSTATION_TOKEN: wsToken,
    },
  });

  const cloudProxy = opts.useCloudProxy !== false ? await startCloudProxy(cloud.baseUrl) : null;
  const cloudProxyUrl = cloudProxy?.url ?? cloud.apiUrl;

  const stack: TwinStackHandle = {
    tmpDir, cloudDataDir, cloudDbFile: cloud.dbFile, hotFolderDir,
    wsStatePath, wsQueuePath, wsWalPath, wsOverridePath,
    wsToken, wsOrigin, cloudOrigin: cloud.baseUrl, cloudProxyUrl,
    adminToken: "", twin, cloud, cloudProxy, wsProc: null,
    wsLogs: wsRing.lines, cloudLogs: cloud.logs, results,
    lastEgoCleanup: { closed: false, remainingMatches: -1, detail: "not run" },

    async cloudInvokeRaw<T = Record<string, unknown>>(action: string, payload: Record<string, unknown> = {}, o: { app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; nowUtcMs?: number; skipAdminToken?: boolean; extraHeaders?: Record<string, string> } = {}) {
      const useAdmin = !o.openid && !o.reviewerToken && !o.skipAdminToken;
      const body: Record<string, unknown> = {
        action, payload,
        ...(o.app ? { app: o.app } : {}),
        ...(o.openid ? { openid: o.openid } : {}),
        ...(o.reviewerToken ? { reviewerToken: o.reviewerToken } : {}),
        ...(useAdmin && stack.adminToken ? { adminToken: stack.adminToken } : {}),
        ...(o.nowUtcMs !== undefined ? { nowUtcMs: o.nowUtcMs } : {}),
      };
      return fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>(
        cloud.apiUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(useAdmin && stack.adminToken ? { Authorization: `Bearer ${stack.adminToken}` } : {}),
            ...(o.extraHeaders ?? {}),
          },
          body: JSON.stringify(body),
        },
        60_000,
      );
    },

    async cloudInvoke<T = Record<string, unknown>>(action: string, payload: Record<string, unknown> = {}, o = {}) {
      const r = await stack.cloudInvokeRaw<T>(action, payload, o);
      if (!r.ok || !r.json.ok) throw new Error(`cloud ${action} failed (HTTP ${r.status} ${r.json.code ?? ""}): ${r.json.message ?? r.rawText}`);
      return r.json.data as T;
    },

    async cloudDevCron(action: string) {
      const r = await fetchJson<{ ok: boolean; data?: Record<string, unknown>; message?: string }>(`${cloud.baseUrl}/__dev/cron`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }),
      }, 60_000);
      if (!r.ok || !r.json.ok) throw new Error(`dev cron ${action} failed: ${r.json.message ?? r.rawText}`);
      return r.json.data ?? {};
    },

    async cloudLoginFreshAdmin() {
      const r = await stack.cloudInvokeRaw<{ token?: string }>("admin.login", { passcode: opts.adminPasscode, operatorId: opts.operatorId, persistDevice: false }, { skipAdminToken: true });
      assert(r.ok && r.json.ok && r.json.data?.token, `admin.login failed: ${r.rawText}`);
      stack.adminToken = r.json.data.token;
      return stack.adminToken;
    },

    async cleanupCloudOrders(externalOrderIds: readonly string[], reason: string) {
      if (externalOrderIds.length === 0) return;
      await stack.cloudInvoke("admin.commitDouyinCsv", {
        orderRows: [],
        refundRows: externalOrderIds.map((externalOrderId) => ({ externalOrderId, refundStatus: "refunded", stage: "confirmed", reason })),
        confirmZeroRefundsToday: false,
        doudianShopId: "D1",
      });
    },

    async wsApi<T = Record<string, unknown>>(method: "GET" | "POST", routePath: string, body?: Record<string, unknown>, o?: number | { timeoutMs?: number; token?: string | null; origin?: string }) {
      const cfg = typeof o === "number" ? { timeoutMs: o } : (o ?? {});
      const headers: Record<string, string> = {};
      const tok = cfg.token === undefined ? wsToken : cfg.token;
      if (tok !== null) headers["X-Workstation-Token"] = tok;
      if (cfg.origin) headers.Origin = cfg.origin;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      return fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>(`${wsOrigin}${routePath}`, {
        method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }, cfg.timeoutMs ?? 120_000);
    },

    async wsStatus() {
      const r = await stack.wsApi<WorkstationStatusPayload>("GET", "/api/workstation/status");
      assert(r.ok && r.json.ok && r.json.data, `GET /api/workstation/status failed: ${r.rawText}`);
      return r.json.data;
    },

    async spawnWorkstationProcess(extraConfig: Record<string, unknown> = {}) {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, "packages/workstation/src/server.ts")], {
        cwd: REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildIsolatedEnv(process.env, {
          WXTZ_WORKSTATION_PORT: String(opts.workstationPort),
          WXTZ_WORKSTATION_HOST: "127.0.0.1",
          WXTZ_STATE_PATH: wsStatePath,
          WXTZ_QUEUE_PATH: wsQueuePath,
          WXTZ_DISPATCH_WAL_PATH: wsWalPath,
          WXTZ_OVERRIDE_PATH: wsOverridePath,
          WXTZ_HOT_FOLDER_DIR: hotFolderDir,
          WXTZ_EGO_SPACE_NAME: opts.egoSpaceName,
          WXTZ_DOUDIAN_ORIGIN: twin.origin,
          WXTZ_CLOUD_API_URL: cloudProxyUrl,
          WXTZ_WORKSTATION_TOKEN: wsToken,
          WXTZ_ADMIN_TOKEN: stack.adminToken,
        }, opts.tag),
      });
      child.stdout?.on("data", (buf: Buffer) => wsRing.push(buf));
      child.stderr?.on("data", (buf: Buffer) => wsRing.push(buf, "[stderr] "));
      await waitForHealth(`${wsOrigin}/health`, `workstation :${opts.workstationPort}`, 25_000);
      const cfgRes = await stack.wsApi("POST", "/api/workstation/config", {
        channelDriver: "ego_cdp", autopilotEnabled: false, autopilotMode: "full_auto", enableAutoStockCruise: false,
        enableFrontierPush: true, onlinePostDirectRpc: true, doudianShopId: "D1",
        primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", maxFreightFen: 600,
        cloudEndpointUrl: cloudProxyUrl, cloudAdminToken: stack.adminToken, csvHotFolderDir: hotFolderDir,
        ...(opts.workstationConfigOverrides ?? {}), ...extraConfig,
      });
      assert(cfgRes.ok && cfgRes.json.ok, `configure workstation failed: ${cfgRes.rawText}`);
      stack.wsProc = child;
      return child;
    },

    async chaosReset() {
      const r = await fetchJson(`${twin.origin}/__chaos/reset`, { method: "POST" });
      assert(r.ok, `POST /__chaos/reset failed: ${r.rawText}`);
    },
    async chaosSeed(payload) {
      const r = await fetchJson(`${twin.origin}/__chaos/seed`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      assert(r.ok, `POST /__chaos/seed failed: ${r.rawText}`);
    },
    async chaosConfig(patch) {
      const r = await fetchJson(`${twin.origin}/__chaos/config`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) });
      assert(r.ok, `POST /__chaos/config failed: ${r.rawText}`);
    },
    async chaosCaptchaSolve() {
      const r = await fetchJson(`${twin.origin}/__chaos/captcha/solve`, { method: "POST" });
      assert(r.ok, `POST /__chaos/captcha/solve failed: ${r.rawText}`);
    },
    async chaosWsPush(body) {
      const r = await fetchJson<{ ok: boolean; clients?: number; disconnected?: number }>(`${twin.origin}/__chaos/ws/push`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      assert(r.ok && r.json.ok, `POST /__chaos/ws/push failed: ${r.rawText}`);
      return r.json;
    },
    async chaosState() {
      const r = await fetchJson<ChaosState>(`${twin.origin}/__chaos/state`);
      assert(r.ok, `GET /__chaos/state failed: ${r.rawText}`);
      return r.json;
    },

    async seedMomoStyleAndBind() {
      await stack.cloudInvoke("admin.upsertPattern", { _id: "pat_momo_01", skuCode: "TZ-MOMO-01", version: 1, status: "approved", parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "奶白 环起 6X", stitchCount: 6 }] }] });
      await stack.cloudInvoke("admin.upsertStyle", { _id: "TZ-MOMO-01", name: "天真宝宝·momo 钥匙扣", standardMin: 75, patternId: "pat_momo_01", yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 15 }], yarnPoolAccrualFen: 350, craftFeeFen: 2400, weaverShipShareFen: 300, status: "active" });
      await stack.cloudInvoke("admin.upsertProduct", { _id: "prod_momo_mto", skuCode: "TZ-MOMO-01", saleType: "made_to_order", title: "天真宝宝·momo 钥匙扣", priceFen: 4900, isOnSale: true });
      for (const st of SIM_STYLES) {
        await stack.cloudInvoke("admin.bindStyleDoudianProduct", { skuCode: st.skuCode, doudianProductId: st.productId, autoSyncDoudianStock: true });
      }
    },

    async seedWeavers(weavers: SimWeaverSpec[], o = {}) {
      for (const w of weavers) {
        await stack.cloudInvoke("admin.upsertWeaverProfile", {
          userId: w.userId, phone: w.phone, realName: w.realName, nickname: w.realName, weaverNo: w.weaverNo,
          regionCode: "jzh", pool: "live", shippingMode: "auto_pickup", doudianShopId: "D1", doudianAddrSyncState: "synced",
          acceptingOrders: true, dailyCapacityMin: o.dailyCapacityMin ?? 480, creditScore: 120,
          sendAddress: { province: w.province, city: w.city, district: w.district, detail: w.detail, contactName: w.realName, contactPhone: w.phone },
        });
        await stack.cloudInvoke("auth.login", { phone: w.phone, nickname: w.realName }, { app: "mp-weaver", openid: w.openid });
        const stickers = await stack.cloudInvoke<{ codes: string[] }>("admin.generateBagStickers", { weaverId: w.userId, qty: o.stickerQty ?? 8 });
        w.bagCodes.push(...(stickers.codes ?? []));
      }
    },

    async createReadyToShipPackageForWeaver(allWeavers, params) {
      const skuCode = params.skuCode ?? "TZ-SASA-01";
      const simNow = yesterdayDaytimeCstMs();
      const allLiveIds = ["usr_w_live_01", "usr_e2e_weaver_zj01", "usr_w_mp_02", ...allWeavers.map((w) => w.userId)];
      await Promise.all(allLiveIds.map((uid) => stack.cloudInvoke("admin.manageWeaverStatus", { userId: uid, acceptingOrders: uid === params.targetWeaver.userId })));
      await stack.cloudInvoke("admin.commitDouyinCsv", {
        orderRows: [{
          externalOrderId: params.externalOrderId, skuCode, qty: 1, paidFen: params.paidFen ?? 5800,
          province: params.province ?? "浙江省", city: params.city ?? "杭州市",
          maskedName: params.buyerName ?? `买家_${params.externalOrderId.slice(-4)}`,
          maskedPhone: params.buyerPhone ?? `139****${params.externalOrderId.slice(-4)}`,
        }],
        refundRows: [], confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: simNow - 120_000, autoDispatchNow: false,
      }, { nowUtcMs: simNow - 120_000 });
      await stack.cloudInvoke("cron.dispatchTick", {}, { nowUtcMs: simNow });
      const card = await stack.cloudInvoke<{ found: boolean; packageId?: string; packageStatus?: string; weaverNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: params.externalOrderId });
      assert(card.found && card.packageId, `Failed to locate package for ${params.externalOrderId}`);
      assert.equal(card.packageStatus, "offered", `Expected offered for ${card.packageId}, got ${card.packageStatus}`);
      assert.equal(card.weaverNo, params.targetWeaver.weaverNo, `Expected ${params.targetWeaver.weaverNo}, got ${card.weaverNo}`);
      const packageId = card.packageId;
      const offerRes = await stack.cloudInvoke<{ status: string }>("weaver.respondOffer", { packageId, decision: "accept" }, { app: "mp-weaver", openid: params.targetWeaver.openid, nowUtcMs: simNow + 60_000 });
      if (offerRes.status === "making" || !offerRes.status) {
        const sub = await stack.cloudInvoke<{ reviewId?: string; nextStatus?: string }>("weaver.submitFinishedWork", {
          packageId,
          photoSlots: { frontOnScaleCard: "cloud://local/front-ok.png", sidePlumpness: "cloud://local/side-ok.png" },
          imageHashes: [`hash_f_${params.externalOrderId}`, `hash_s_${params.externalOrderId}`],
        }, { app: "mp-weaver", openid: params.targetWeaver.openid, nowUtcMs: simNow + 120_000 });
        if (sub.nextStatus === "photo_review" && sub.reviewId) {
          await stack.cloudInvoke("admin.arbitratePhotoReview", { reviewId: sub.reviewId, approve: true }, { nowUtcMs: simNow + 180_000 });
        }
      }
      const bagCode = params.targetWeaver.bagCodes.shift();
      assert(bagCode, `No unused bag sticker remaining for ${params.targetWeaver.weaverNo}`);
      const sealRes = await stack.cloudInvoke<{ status: string }>("weaver.sealAndSubmit", {
        packageId, bagStickerCode: bagCode, sealedPhotoFileId: "cloud://local/front-ok.png",
      }, { app: "mp-weaver", openid: params.targetWeaver.openid, nowUtcMs: simNow + 240_000 });
      assert.equal(sealRes.status, "ready_to_ship", `Expected ready_to_ship, got ${sealRes.status}`);
      await Promise.all(allWeavers.map((w) => stack.cloudInvoke("admin.manageWeaverStatus", { userId: w.userId, acceptingOrders: true })));
      return { packageId, bagCode };
    },

    async runScenario(id, name, fn) {
      const t0 = performance.now();
      try {
        const metrics = await fn();
        const ms = Math.round(performance.now() - t0);
        results.push({ id, name, ok: true, ms, metrics });
        console.log(`[PASS] ${id} ${name} (${ms}ms)`);
        return true;
      } catch (err) {
        const ms = Math.round(performance.now() - t0);
        const message = err instanceof Error ? err.message : String(err);
        results.push({ id, name, ok: false, ms, metrics: {}, error: message });
        console.error(`[FAIL] ${id} ${name} (${ms}ms): ${message}`);
        return false;
      }
    },

    cleanup: () => Promise.resolve(),
  };

  let cleanupPromise: Promise<void> | null = null;
  stack.cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      console.log(`[teardown] Stopping workstation :${opts.workstationPort} and cloud :${opts.cloudPort}...`);
      await terminateProcess(stack.wsProc, `workstation :${opts.workstationPort}`);
      stack.wsProc = null;
      await cloud.stop();
      if (cloudProxy) await cloudProxy.close().catch(() => {});
      await twin.close().catch(() => {});
      stack.lastEgoCleanup = await closeDedicatedEgoSpace(opts.egoSpaceName, opts.egoSessionId, buildIsolatedEnv(process.env, { WXTZ_OVERRIDE_PATH: wsOverridePath, WXTZ_WORKSTATION_TOKEN: wsToken }, opts.tag));
      console.log(`[teardown] ${stack.lastEgoCleanup.detail}`);
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    })();
    return cleanupPromise;
  };

  const onSig = (sig: string, code: number) => {
    console.warn(`[signal] Received ${sig}, tearing down ${opts.tag} stack...`);
    void stack.cleanup().finally(() => process.exit(code));
  };
  process.on("SIGINT", () => onSig("SIGINT", 130));
  process.on("SIGTERM", () => onSig("SIGTERM", 143));

  await stack.cloudLoginFreshAdmin();
  await stack.cloudInvoke("admin.updateSettings", {
    dispatch: { dispatchStart: "00:00", dispatchEnd: "23:59" },
    doudian: { driver: "ego_cdp", presaleCoolMin: 0, spotCoolMin: 0 },
  });
  await stack.cleanupCloudOrders(["DY_SEED_READY_01"], `${opts.tag} baseline cleanup`);
  if (opts.startWorkstation !== false) {
    console.log(`[bootstrap] Starting real workstation server on 127.0.0.1:${opts.workstationPort}...`);
    await stack.spawnWorkstationProcess();
  }
  return stack;
}

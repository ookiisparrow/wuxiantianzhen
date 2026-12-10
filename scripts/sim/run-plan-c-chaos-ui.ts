#!/usr/bin/env node
/**
 * Plan C: Network Chaos Proxy + Dirty-Data Fuzzing + Real `ego lite` Admin Console UI E2E Runner.
 *
 * Scenarios:
 *   C1 · Real HTTP Network Chaos Proxy (:3896 -> :3897) + 10-way concurrent JWT single-flight
 *        refresh + 600-row chunked commit under 200ms–1,800ms jitter & 5% HTTP 502/504 HTML errors.
 *   C2 · 7-case Dirty-Data & Protocol Fuzzing Matrix across @wxtz/shared, admin CSV parsers,
 *        workstation JSON parsers, and live :3897 /wxtz-api.
 *   C3 · Real `ego lite` Admin Console UI E2E inside dedicated space "wxtz-plan-c-admin-ui"
 *        against isolated dev-server (:3897) + workstation (:3887).
 *
 * Usage:
 *   node scripts/sim/run-plan-c-chaos-ui.ts                # full C1 + C2 + C3
 *   node scripts/sim/run-plan-c-chaos-ui.ts --only=c1,c2   # subset
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COLLECTIONS,
  isCorruptedExcelOrderId,
  parseDouyinSpreadsheetBuffer,
  type DoudianDeltaProbeSnapshot,
} from "@wxtz/shared";
import {
  DoudianEgoCdpDriver,
  createWorkstationServer,
  parseDoudianAftersaleListJson,
  parseDoudianShippingBillJson,
  type EgoBrowserTransport,
  type PassiveCaptureResult,
} from "@wxtz/workstation";
import {
  decodeCsvBytes,
  mapDouyinOrderRows,
  mapDouyinRefundRows,
  parseCsvText,
  parseSpreadsheetBytes,
} from "../../packages/admin/src/douyinCsvParse.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");

const DEV_SERVER_HOST = "127.0.0.1";
const DEV_SERVER_PORT = Number(process.env.WXTZ_PLAN_C_DEV_PORT || 3897);
const CHAOS_PROXY_PORT = Number(process.env.WXTZ_PLAN_C_PROXY_PORT || 3896);
const WORKSTATION_PORT = Number(process.env.WXTZ_PLAN_C_WS_PORT || 3887);
const ADMIN_PASSCODE = "PlanCChaosPass!2026";
const EGO_SPACE_NAME = "wxtz-plan-c-admin-ui";
const DEFAULT_EGO_BIN = path.join(os.homedir(), ".local", "bin", "ego-browser");

const STRIPPED_LIVE_ENV_KEYS = [
  "WXTZ_DOUDIAN_APP_KEY",
  "WXTZ_DOUDIAN_APP_SECRET",
  "WXTZ_DOUDIAN_ACCESS_TOKEN",
  "WXTZ_ARIA_HEALER_URL",
  "WXTZ_ARIA_HEALER_KEY",
  "WXTZ_CLOUD_ENV",
  "TCB_ENV_ID",
] as const;

function buildIsolatedEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of STRIPPED_LIVE_ENV_KEYS) {
    delete env[key];
  }
  return {
    ...env,
    WXTZ_SIM_ONLY: "1",
    WXTZ_DISABLE_BROWSER_PKILL: "1",
    WXTZ_OVERRIDE_PATH:
      overrides.WXTZ_OVERRIDE_PATH ?? path.join(os.tmpdir(), `wxtz-plan-c-override-${process.pid}.json`),
    WXTZ_WORKSTATION_TOKEN:
      overrides.WXTZ_WORKSTATION_TOKEN ?? `plan_c_ephemeral_${crypto.randomBytes(12).toString("hex")}`,
    ...overrides,
  };
}

interface PlanCActiveResources {
  ws: ReturnType<typeof createWorkstationServer> | null;
  chaosProxy: ChaosProxyHandle | null;
  egoChild: ChildProcess | null;
  egoSpaceTouched: boolean;
}

type ScenarioKey = "c1" | "c2" | "c3";

interface DevServerHandle {
  child: ChildProcess;
  baseUrl: string;
  apiUrl: string;
  dataDir: string;
  dbFile: string;
  stop: () => Promise<void>;
}

interface ChaosProxyConfig {
  jitterMinMs: number;
  jitterMaxMs: number;
  transientGatewayErrorRate: number;
  forceExpireToken: string | null;
  refreshDelayMs: number;
  guaranteedGatewayError?: {
    action: string;
    onCallNumber: number;
    status: 502 | 504;
  } | null;
  maxInjectedGatewayErrors: number;
}

interface ChaosProxyMetrics {
  totalRequests: number;
  forced401Count: number;
  refreshSessionCount: number;
  injected502Count: number;
  injected504Count: number;
  commitChunkSizes: number[];
  observedLatenciesMs: number[];
  actionCounts: Record<string, number>;
  lastSeenToken: string;
}

interface ChaosProxyHandle {
  server: http.Server;
  url: string;
  config: ChaosProxyConfig;
  metrics: ChaosProxyMetrics;
  resetMetrics: () => void;
  close: () => Promise<void>;
}

function parseSelectedScenarios(argv: readonly string[]): Set<ScenarioKey> {
  const valid: readonly ScenarioKey[] = ["c1", "c2", "c3"];
  let rawOnly = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--only=")) {
      rawOnly = arg.slice("--only=".length);
    } else if (arg === "--only" && argv[i + 1]) {
      rawOnly = argv[++i] ?? "";
    }
  }
  if (!rawOnly.trim()) return new Set(valid);
  const picked = new Set<ScenarioKey>();
  for (const part of rawOnly.split(",")) {
    const k = part.trim().toLowerCase() as ScenarioKey;
    if (!valid.includes(k)) {
      throw new Error(`Invalid --only scenario "${part}". Expected subset of c1,c2,c3.`);
    }
    picked.add(k);
  }
  if (picked.size === 0) return new Set(valid);
  return picked;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function csvEscape(v: string | number): string {
  const s = String(v);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function encodeGb18030(utf8Text: string): Uint8Array {
  const out = execFileSync(
    "python3",
    ["-c", "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read().decode('utf-8').encode('gb18030'))"],
    { input: Buffer.from(utf8Text, "utf8"), maxBuffer: 20 * 1024 * 1024 },
  );
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

async function readStreamBuffer(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function startIsolatedDevServer(
  dataDir: string,
  workstationToken: string,
  overridePath: string,
): Promise<DevServerHandle> {
  fs.mkdirSync(dataDir, { recursive: true });
  const devScript = path.join(REPO_ROOT, "scripts", "dev-server.ts");
  const child = spawn(
    process.execPath,
    [
      devScript,
      "--host",
      DEV_SERVER_HOST,
      "--port",
      String(DEV_SERVER_PORT),
      "--data-dir",
      dataDir,
      "--run-id",
      "plan-c-chaos-ui",
      "--reset",
      "--mock-ports",
    ],
    {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildIsolatedEnv(process.env, {
        WXTZ_ADMIN_PASSCODE: ADMIN_PASSCODE,
        WXTZ_OVERRIDE_PATH: overridePath,
        WXTZ_WORKSTATION_TOKEN: workstationToken,
      }),
    },
  );

  let stderrBuf = "";
  let stdoutBuf = "";
  child.stdout?.on("data", (d: Buffer) => { stdoutBuf += d.toString("utf8"); });
  child.stderr?.on("data", (d: Buffer) => { stderrBuf += d.toString("utf8"); });

  const baseUrl = `http://${DEV_SERVER_HOST}:${DEV_SERVER_PORT}`;
  const apiUrl = `${baseUrl}/wxtz-api`;
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`dev-server exited prematurely (${child.exitCode}): ${stderrBuf || stdoutBuf}`);
    }
    try {
      const res = await fetch(`${baseUrl}/__doctor`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const json = (await res.json()) as { ok?: boolean; port?: number };
        if (json.ok && json.port === DEV_SERVER_PORT) {
          ready = true;
          break;
        }
      }
    } catch {
      // still booting
    }
    await sleep(150);
  }
  if (!ready) {
    child.kill("SIGKILL");
    throw new Error(`Timed out waiting for isolated dev-server on ${baseUrl}. stderr=${stderrBuf}`);
  }

  const stop = async (): Promise<void> => {
    if (child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try { child.kill("SIGTERM"); } catch { resolve(); }
    });
  };

  return {
    child,
    baseUrl,
    apiUrl,
    dataDir,
    dbFile: path.join(dataDir, "db.json"),
    stop,
  };
}

async function resetDevServer(dev: DevServerHandle): Promise<void> {
  const res = await fetch(`${dev.baseUrl}/__dev/reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(res.status, 200, "dev-server reset must return HTTP 200");
  const json = (await res.json()) as { ok?: boolean };
  assert.equal(json.ok, true, "dev-server reset must return ok: true");
}

async function callCloudApi<T = Record<string, unknown>>(
  apiUrl: string,
  action: string,
  payload: Record<string, unknown>,
  adminToken?: string,
): Promise<{ ok: boolean; data?: T; code?: string; message?: string }> {
  const res = await fetch(apiUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
    },
    body: JSON.stringify({
      action,
      ...(adminToken ? { adminToken } : {}),
      payload,
    }),
    signal: AbortSignal.timeout(25_000),
  });
  return (await res.json()) as { ok: boolean; data?: T; code?: string; message?: string };
}

function readDbCollections(dbFile: string): Record<string, Array<Record<string, unknown>>> {
  const raw = JSON.parse(fs.readFileSync(dbFile, "utf8")) as {
    collections?: Record<string, Array<Record<string, unknown>>>;
  };
  return raw.collections ?? {};
}

async function startChaosProxy(upstreamApiUrl: string): Promise<ChaosProxyHandle> {
  const config: ChaosProxyConfig = {
    jitterMinMs: 0,
    jitterMaxMs: 0,
    transientGatewayErrorRate: 0,
    forceExpireToken: null,
    refreshDelayMs: 0,
    guaranteedGatewayError: null,
    maxInjectedGatewayErrors: 0,
  };

  const makeEmptyMetrics = (): ChaosProxyMetrics => ({
    totalRequests: 0,
    forced401Count: 0,
    refreshSessionCount: 0,
    injected502Count: 0,
    injected504Count: 0,
    commitChunkSizes: [],
    observedLatenciesMs: [],
    actionCounts: {},
    lastSeenToken: "",
  });

  const metrics: ChaosProxyMetrics = makeEmptyMetrics();
  const resetMetrics = () => {
    Object.assign(metrics, makeEmptyMetrics());
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const startedAt = Date.now();
      const rawBuf = await readStreamBuffer(req);
      const rawText = rawBuf.toString("utf8");
      let parsed: Record<string, unknown> = {};
      try {
        parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }
      const action = typeof parsed.action === "string" ? parsed.action : "";
      const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length).trim() : "";
      const bodyToken = typeof parsed.adminToken === "string" ? parsed.adminToken.trim() : "";
      const reqToken = bodyToken || bearer;

      metrics.totalRequests++;
      if (action) {
        metrics.actionCounts[action] = (metrics.actionCounts[action] ?? 0) + 1;
      }
      if (reqToken) {
        metrics.lastSeenToken = reqToken;
      }
      if (action === "admin.refreshSession") {
        metrics.refreshSessionCount++;
      }
      if (action === "admin.commitDouyinCsv") {
        const pl = parsed.payload as Record<string, unknown> | undefined;
        const orderRows = Array.isArray(pl?.orderRows) ? pl.orderRows : [];
        metrics.commitChunkSizes.push(orderRows.length);
      }

      // Apply configured latency jitter or refresh delay
      if (action === "admin.refreshSession" && config.refreshDelayMs > 0) {
        await sleep(config.refreshDelayMs);
      } else if (config.jitterMaxMs > 0) {
        const min = Math.max(0, config.jitterMinMs);
        const max = Math.max(min, config.jitterMaxMs);
        const delayMs = min + Math.floor(Math.random() * (max - min + 1));
        if (delayMs > 0) await sleep(delayMs);
      }

      // Forced mid-flight 401 AUTH_EXPIRED injection for single-flight refresh verification
      if (
        config.forceExpireToken &&
        action !== "admin.refreshSession" &&
        reqToken === config.forceExpireToken
      ) {
        metrics.forced401Count++;
        metrics.observedLatenciesMs.push(Date.now() - startedAt);
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: false,
            code: "FORBIDDEN",
            message: "AUTH_EXPIRED: 管理员令牌已失效，请刷新会话",
          }),
        );
        return;
      }

      // Transient HTTP 502/504 gateway failure injection (non-JSON HTML body like a real gateway)
      const totalInjected = metrics.injected502Count + metrics.injected504Count;
      let injectStatus: 502 | 504 | null = null;
      if (
        config.guaranteedGatewayError &&
        action === config.guaranteedGatewayError.action &&
        metrics.actionCounts[action] === config.guaranteedGatewayError.onCallNumber
      ) {
        injectStatus = config.guaranteedGatewayError.status;
      } else if (
        config.transientGatewayErrorRate > 0 &&
        totalInjected < config.maxInjectedGatewayErrors &&
        action !== "admin.refreshSession" &&
        Math.random() < config.transientGatewayErrorRate
      ) {
        injectStatus = Math.random() < 0.5 ? 502 : 504;
      }

      if (injectStatus !== null) {
        if (injectStatus === 502) metrics.injected502Count++;
        else metrics.injected504Count++;
        metrics.observedLatenciesMs.push(Date.now() - startedAt);
        const title = injectStatus === 502 ? "502 Bad Gateway" : "504 Gateway Timeout";
        res.writeHead(injectStatus, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><p>openresty/edge-gw</p></body></html>`);
        return;
      }

      // Forward to upstream dev-server /wxtz-api
      const upstreamRes = await fetch(upstreamApiUrl, {
        method: req.method ?? "POST",
        headers: {
          "Content-Type": "application/json",
          ...(authHeader ? { Authorization: authHeader } : {}),
        },
        body: rawText,
        signal: AbortSignal.timeout(25_000),
      });
      const respBuf = Buffer.from(await upstreamRes.arrayBuffer());
      metrics.observedLatenciesMs.push(Date.now() - startedAt);
      res.writeHead(upstreamRes.status, {
        "Content-Type": upstreamRes.headers.get("content-type") ?? "application/json; charset=utf-8",
      });
      res.end(respBuf);
    })().catch((err: unknown) => {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(502, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<html><body>502 Proxy Forward Error: ${err instanceof Error ? err.message : String(err)}</body></html>`);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(CHAOS_PROXY_PORT, DEV_SERVER_HOST, () => resolve());
  });

  return {
    server,
    url: `http://${DEV_SERVER_HOST}:${CHAOS_PROXY_PORT}/wxtz-api`,
    config,
    metrics,
    resetMetrics,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function createBaseMockTransport(overrides: Partial<EgoBrowserTransport> = {}): EgoBrowserTransport {
  const emptyCapture = (pageUrl: string, url: string, body: unknown): PassiveCaptureResult => ({
    pageUrl,
    finalUrl: pageUrl,
    authRedirected: false,
    captchaDetected: false,
    captureMethod: "direct_fetch",
    responses: [{ url, status: 200, body }],
    pagesCaptured: 1,
    truncated: false,
    stopReason: "completed",
  });

  return {
    async capturePassiveJson(params) {
      if (params.directFetchKind === "orderList" || params.pageUrl.includes("/morder/")) {
        return emptyCapture(params.pageUrl, "https://fxg.jinritemai.com/api/order/searchlist", {
          err_no: 0,
          data: [],
          total: 0,
        });
      }
      if (params.directFetchKind === "aftersaleList" || params.pageUrl.includes("/aftersale")) {
        return emptyCapture(params.pageUrl, "https://fxg.jinritemai.com/after_sale/pc/list", {
          err_no: 0,
          data: { items: [], total: 0 },
        });
      }
      if (params.directFetchKind === "addressList" || params.pageUrl.includes("/address-list")) {
        return emptyCapture(params.pageUrl, "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList", {
          err_no: 0,
          data: { address_list: [], normal_address_count: 0 },
        });
      }
      return emptyCapture(params.pageUrl, "https://fxg.jinritemai.com/product/tproduct/list", {
        err_no: 0,
        data: [],
      });
    },
    async runDeltaProbe(): Promise<DoudianDeltaProbeSnapshot> {
      return {
        ok: true,
        checkedAt: Date.now(),
        durationMs: 25,
        authRedirected: false,
        captchaDetected: false,
        stockUpOrders: 0,
        aftersaleWaitAuditCount: 0,
        aftersalePlatformAutoCount: 0,
        aftersaleAggregateTotal: 0,
        parcelTotal: 0,
        parcelAnomalyCount: 0,
      };
    },
    async executeCloneListing() {
      throw new Error("Mock transport: executeCloneListing not used in Plan C");
    },
    async executeStockDrawerUpdate() {
      throw new Error("Mock transport: executeStockDrawerUpdate not used in Plan C");
    },
    async executeOnlinePostGroup() {
      throw new Error("Mock transport: executeOnlinePostGroup not used in Plan C");
    },
    async executeAddressModalPrefill() {
      throw new Error("Mock transport: executeAddressModalPrefill not used in Plan C");
    },
    ...overrides,
  };
}

function buildDoudianSearchListOrderItems(count: number, idPrefix: string): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= count; i++) {
    const seq = String(i).padStart(4, "0");
    const orderId = `${idPrefix}${seq}`;
    const phoneTail = String(1000 + (i % 8999)).padStart(4, "0");
    items.push({
      shop_order_id: orderId,
      order_status: 2,
      pay_amount: 5800,
      receiver_info: {
        post_addr: { province: { name: "浙江省" }, city: { name: "杭州市" } },
        post_receiver: `买家${seq}`,
        post_tel: `138****${phoneTail}`,
      },
      product_item: [
        {
          item_order_id: orderId,
          merchant_sku_code: "TZ-SASA-01",
          combo_num: 1,
          pay_amount: 5800,
        },
      ],
    });
  }
  return items;
}

// ============================================================================
// Scenario C1 · Network Chaos Proxy + 10-Way Concurrent JWT Single-Flight Refresh
// ============================================================================
async function runC1(
  dev: DevServerHandle,
  tmpRoot: string,
  active: PlanCActiveResources,
): Promise<Record<string, unknown>> {
  console.log("\n=== [C1] Real HTTP Network Chaos Proxy + 10-Way Concurrent JWT Single-Flight + 600-Row Chunked Commit ===");
  await resetDevServer(dev);

  const loginRes = await callCloudApi<{
    token: string;
    deviceId: string;
    refreshToken: string;
  }>(dev.apiUrl, "admin.login", {
    passcode: ADMIN_PASSCODE,
    persistDevice: true,
    deviceLabel: "plan-c-c1-workstation",
  });
  assert.equal(loginRes.ok, true, `C1 admin.login failed: ${loginRes.message}`);
  const initialToken = loginRes.data!.token;
  const deviceId = loginRes.data!.deviceId;
  const refreshToken = loginRes.data!.refreshToken;
  assert.ok(initialToken && deviceId && refreshToken, "C1 login must issue token, deviceId, and refreshToken");

  // Wait 60ms so refreshed JWT has a distinct `exp` timestamp and token value
  await sleep(60);

  const chaosProxy = await startChaosProxy(dev.apiUrl);
  active.chaosProxy = chaosProxy;
  const c1OrderPrefix = "790000000000000";
  const mockOrders600 = buildDoudianSearchListOrderItems(600, c1OrderPrefix);

  const c1Transport = createBaseMockTransport({
    async capturePassiveJson(params) {
      if (params.directFetchKind === "orderList" || params.pageUrl.includes("/morder/")) {
        return {
          pageUrl: params.pageUrl,
          finalUrl: params.pageUrl,
          authRedirected: false,
          captchaDetected: false,
          captureMethod: "direct_fetch",
          responses: [
            {
              url: "https://fxg.jinritemai.com/api/order/searchlist?page=0",
              status: 200,
              body: { err_no: 0, data: mockOrders600, total: mockOrders600.length },
            },
          ],
          pagesCaptured: 1,
          truncated: false,
          stopReason: "completed",
        };
      }
      return {
        pageUrl: params.pageUrl,
        finalUrl: params.pageUrl,
        authRedirected: false,
        captchaDetected: false,
        captureMethod: "direct_fetch",
        responses: [
          {
            url: "https://fxg.jinritemai.com/after_sale/pc/list?page=0",
            status: 200,
            body: { err_no: 0, data: { items: [], total: 0 } },
          },
        ],
        pagesCaptured: 1,
        truncated: false,
        stopReason: "completed",
      };
    },
  });

  const ws = createWorkstationServer({
    port: WORKSTATION_PORT,
    host: DEV_SERVER_HOST,
    transport: c1Transport,
    statePath: null,
    queuePath: path.join(tmpRoot, "c1-task-queue.json"),
    dispatchCheckpointPath: null,
    workstationToken: `plan-c1-${crypto.randomBytes(8).toString("hex")}`,
    initialConfig: {
      cloudEndpointUrl: chaosProxy.url,
      cloudAdminToken: initialToken,
      deviceId,
      deviceRefreshToken: refreshToken,
    },
  });

  await new Promise<void>((resolve, reject) => {
    ws.server.once("error", reject);
    ws.server.listen(WORKSTATION_PORT, DEV_SERVER_HOST, () => resolve());
  });
  active.ws = ws;

  try {
    // ------------------------------------------------------------------------
    // C1a: 10-way concurrent JWT refresh single-flight
    // ------------------------------------------------------------------------
    chaosProxy.resetMetrics();
    chaosProxy.config.forceExpireToken = initialToken;
    chaosProxy.config.refreshDelayMs = 180;
    chaosProxy.config.jitterMinMs = 0;
    chaosProxy.config.jitterMaxMs = 0;
    chaosProxy.config.transientGatewayErrorRate = 0;
    chaosProxy.config.guaranteedGatewayError = null;
    chaosProxy.config.maxInjectedGatewayErrors = 0;

    const wsBase = `http://${DEV_SERVER_HOST}:${WORKSTATION_PORT}`;
    const burstResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${wsBase}/api/workstation/sync-settings`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Workstation-Token": ws.workstationToken,
          },
          body: "{}",
        }).then(async (r) => ({ status: r.status, json: (await r.json()) as { ok?: boolean; message?: string } })),
      ),
    );

    const c1aSuccessCount = burstResponses.filter((r) => r.status === 200 && r.json.ok === true).length;
    assert.equal(c1aSuccessCount, 10, `Expected all 10 concurrent requests to recover, got ${c1aSuccessCount}`);
    assert.equal(
      chaosProxy.metrics.forced401Count,
      10,
      `Expected all 10 parallel requests to hit forced 401, got ${chaosProxy.metrics.forced401Count}`,
    );
    assert.equal(
      chaosProxy.metrics.refreshSessionCount,
      1,
      `Expected EXACTLY 1 single-flight admin.refreshSession call, got ${chaosProxy.metrics.refreshSessionCount}`,
    );
    assert.notEqual(
      chaosProxy.metrics.lastSeenToken,
      initialToken,
      "Recovered requests must carry the freshly rotated JWT token",
    );
    const c1aSummary = {
      concurrentRequests: 10,
      recoveredOk: c1aSuccessCount,
      forced401Count: chaosProxy.metrics.forced401Count,
      refreshSessionCount: chaosProxy.metrics.refreshSessionCount,
      tokenRotated: chaosProxy.metrics.lastSeenToken !== initialToken,
    };
    console.log("  [C1a PASS] 10-way concurrent JWT single-flight refresh:", JSON.stringify(c1aSummary));

    // ------------------------------------------------------------------------
    // C1b: 600-row chunked CSV commit under 200ms–1,800ms jitter + 5% HTTP 502/504
    // ------------------------------------------------------------------------
    chaosProxy.resetMetrics();
    chaosProxy.config.forceExpireToken = null;
    chaosProxy.config.refreshDelayMs = 0;
    chaosProxy.config.jitterMinMs = 200;
    chaosProxy.config.jitterMaxMs = 1800;
    chaosProxy.config.transientGatewayErrorRate = 0.05;
    chaosProxy.config.guaranteedGatewayError = {
      action: "admin.commitDouyinCsv",
      onCallNumber: 2,
      status: 502,
    };
    chaosProxy.config.maxInjectedGatewayErrors = 2;

    const enqRes = await fetch(`${wsBase}/api/workstation/queue/enqueue`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workstation-Token": ws.workstationToken,
      },
      body: JSON.stringify({
        kind: "sync_orders",
        payload: { pullOnly: true },
        idempotencyKey: "plan-c-c1b-600-chaos",
      }),
    });
    assert.equal(enqRes.status, 200, "Queue enqueue must return HTTP 200");
    const enqJson = (await enqRes.json()) as { ok: boolean; data: { task: { id: string } } };
    assert.equal(enqJson.ok, true);
    const taskId = enqJson.data.task.id;

    // Poll until WorkstationTaskQueue completes automatic retry convergence
    const waitDeadline = Date.now() + 60_000;
    let finalTask: { status: string; attempts: number; lastError?: string } | undefined;
    let finalCounts: Record<string, number> = {};
    while (Date.now() < waitDeadline) {
      const qRes = await fetch(`${wsBase}/api/workstation/queue`, {
        headers: { "X-Workstation-Token": ws.workstationToken },
      });
      const qJson = (await qRes.json()) as {
        ok: boolean;
        data: {
          counts: Record<string, number>;
          tasks: Array<{ id: string; status: string; attempts: number; lastError?: string }>;
        };
      };
      finalCounts = qJson.data.counts;
      finalTask = qJson.data.tasks.find((t) => t.id === taskId);
      if (finalTask && ["succeeded", "dead_letter", "paused_auth", "paused_captcha"].includes(finalTask.status)) {
        break;
      }
      await sleep(400);
    }

    assert.ok(finalTask, "Enqueued sync_orders task must exist in queue snapshot");
    assert.equal(
      finalTask.status,
      "succeeded",
      `Expected sync_orders task to converge to succeeded, got ${finalTask.status} (${finalTask.lastError ?? ""})`,
    );
    assert.ok(finalTask.attempts >= 2, `Expected at least 1 retry after 502/504, got attempts=${finalTask.attempts}`);
    assert.equal(finalCounts.dead_letter ?? 0, 0, "Dead-letter task count must be 0");

    const injectedGatewayTotal = chaosProxy.metrics.injected502Count + chaosProxy.metrics.injected504Count;
    assert.ok(injectedGatewayTotal >= 1, "Must have injected at least 1 real HTTP 502/504 HTML gateway error");
    assert.ok(chaosProxy.metrics.commitChunkSizes.length >= 4, "Expected chunked commit calls across initial + retry attempt");
    assert.ok(
      chaosProxy.metrics.commitChunkSizes.every((n) => n > 0 && n <= 250),
      `Every commit chunk must be <= 250 rows, got ${JSON.stringify(chaosProxy.metrics.commitChunkSizes)}`,
    );
    const minLat = Math.min(...chaosProxy.metrics.observedLatenciesMs);
    const maxLat = Math.max(...chaosProxy.metrics.observedLatenciesMs);
    assert.ok(minLat >= 180, `Expected >=200ms network jitter, observed minLat=${minLat}ms`);
    assert.ok(maxLat < 25_000, `Expected all chunks well under 25s timeout, observed maxLat=${maxLat}ms`);

    // Independent ground-truth check against persisted db.json
    const collections = readDbCollections(dev.dbFile);
    const extIndices = (collections[COLLECTIONS.EXTERNAL_ORDER_INDEX] ?? []).filter((d) =>
      String(d._id ?? "").startsWith(`douyin_online:${c1OrderPrefix}`),
    );
    const c1Orders = (collections[COLLECTIONS.ORDERS] ?? []).filter((d) =>
      String(d.externalOrderId ?? "").startsWith(c1OrderPrefix),
    );
    const uniqueOrderIds = new Set(c1Orders.map((d) => String(d.externalOrderId)));
    assert.equal(extIndices.length, 600, `Expected exact 600 unique external_order_index rows, got ${extIndices.length}`);
    assert.equal(c1Orders.length, 600, `Expected exact 600 orders docs, got ${c1Orders.length}`);
    assert.equal(uniqueOrderIds.size, 600, `Expected 0 duplicate order IDs, got ${uniqueOrderIds.size} unique of ${c1Orders.length}`);

    const c1bSummary = {
      committedUniqueOrders: uniqueOrderIds.size,
      duplicateOrders: c1Orders.length - uniqueOrderIds.size,
      deadLetterTasks: finalCounts.dead_letter ?? 0,
      taskAttempts: finalTask.attempts,
      injected502Count: chaosProxy.metrics.injected502Count,
      injected504Count: chaosProxy.metrics.injected504Count,
      commitChunkSizes: chaosProxy.metrics.commitChunkSizes,
      latencyRangeMs: [minLat, maxLat],
    };
    console.log("  [C1b PASS] 600-row chunked commit under jitter + 502/504:", JSON.stringify(c1bSummary));
    return { c1a: c1aSummary, c1b: c1bSummary };
  } finally {
    if (active.ws === ws) active.ws = null;
    ws.wsHub.closeAll();
    await Promise.resolve(ws.closeTransport?.());
    await new Promise<void>((resolve) => ws.server.close(() => resolve()));
    if (active.chaosProxy === chaosProxy) active.chaosProxy = null;
    await chaosProxy.close();
  }
}

// ============================================================================
// Scenario C2 · 7-Case Dirty-Data & Protocol Fuzzing Matrix
// ============================================================================
async function runC2(dev: DevServerHandle): Promise<Record<string, unknown>> {
  console.log("\n=== [C2] 7-Case Dirty-Data & Protocol Fuzzing Matrix ===");
  await resetDevServer(dev);

  const loginRes = await callCloudApi<{ token: string }>(dev.apiUrl, "admin.login", {
    passcode: ADMIN_PASSCODE,
    persistDevice: false,
    deviceLabel: "plan-c-c2-fuzz",
  });
  assert.equal(loginRes.ok, true, `C2 admin.login failed: ${loginRes.message}`);
  const adminToken = loginRes.data!.token;

  const results: Record<string, unknown> = {};

  // --------------------------------------------------------------------------
  // Case 1: 500-row real GB18030 CSV with rare CJK, embedded commas/CRLF/quotes, fullwidth ￥128.50
  // --------------------------------------------------------------------------
  {
    const rareNames = ["张喆", "李镕", "王䶮"] as const;
    const header = "子订单编号,主订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号,买家留言";
    const lines: string[] = [header];
    for (let i = 1; i <= 500; i++) {
      const seq = String(i).padStart(4, "0");
      const extId = `760010000000000${seq}`;
      const name = rareNames[(i - 1) % rareNames.length]!;
      const phoneTail = String(2000 + i).padStart(4, "0");
      const note = `杭州市西湖区, 灵隐路${i}号\r\n3栋2单元""特快""件-${name}`;
      lines.push(
        [
          extId,
          extId,
          "TZ-SASA-01",
          1,
          "￥128.50",
          "浙江省",
          "杭州市",
          name,
          `139****${phoneTail}`,
          note,
        ]
          .map(csvEscape)
          .join(","),
      );
    }
    const utf8Csv = `${lines.join("\r\n")}\r\n`;
    const gb18030Bytes = encodeGb18030(utf8Csv);

    // Prove the bytes are genuinely GB18030 (must fail strict UTF-8 decoding)
    let utf8Rejected = false;
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(gb18030Bytes);
    } catch {
      utf8Rejected = true;
    }
    assert.equal(utf8Rejected, true, "GB18030 payload must fail strict UTF-8 decode");

    // Layer 1: @wxtz/shared parseDouyinSpreadsheetBuffer
    const sharedBundle = parseDouyinSpreadsheetBuffer(gb18030Bytes, "orders_gb18030_500.csv");
    assert.equal(sharedBundle.kind, "orders");
    assert.equal(sharedBundle.warnings.length, 0, `Unexpected GB18030 warnings: ${sharedBundle.warnings.join("; ")}`);
    assert.equal(sharedBundle.rowCount, 500);
    assert.equal(sharedBundle.orderRows?.length, 500);
    assert.equal(sharedBundle.orderRows![0]!.maskedName, "张喆");
    assert.equal(sharedBundle.orderRows![1]!.maskedName, "李镕");
    assert.equal(sharedBundle.orderRows![2]!.maskedName, "王䶮");
    assert.equal(sharedBundle.orderRows![0]!.paidFen, 12850);
    assert.ok(
      sharedBundle.orderRows![0]!.buyerNote?.includes("杭州市西湖区, 灵隐路1号\r\n3栋2单元\"\"特快\"\"件-张喆"),
      `Embedded comma/CRLF/quotes must decode losslessly, got: ${sharedBundle.orderRows![0]!.buyerNote}`,
    );

    // Layer 2: Admin Console douyinCsvParse.js
    const adminParsed = mapDouyinOrderRows(parseCsvText(decodeCsvBytes(gb18030Bytes)));
    assert.equal(adminParsed.errors.length, 0, `Admin parser errors: ${adminParsed.errors.join("; ")}`);
    assert.equal(adminParsed.rows.length, 500);
    assert.equal(adminParsed.rows[0]!.maskedName, "张喆");
    assert.equal(adminParsed.rows[1]!.maskedName, "李镕");
    assert.equal(adminParsed.rows[2]!.maskedName, "王䶮");
    assert.equal(adminParsed.rows[0]!.paidFen, 12850);

    // Layer 3: Commit all 500 rows in 250-row chunks via real :3897 /wxtz-api
    const gbOrderRows = sharedBundle.orderRows ?? [];
    for (let off = 0; off < gbOrderRows.length; off += 250) {
      const chunk = gbOrderRows.slice(off, off + 250);
      const res = await callCloudApi(
        dev.apiUrl,
        "admin.commitDouyinCsv",
        { orderRows: chunk, refundRows: [], confirmZeroRefundsToday: true },
        adminToken,
      );
      assert.equal(res.ok, true, `GB18030 chunk commit failed: ${res.message}`);
    }
    const cols = readDbCollections(dev.dbFile);
    const gbPersisted = (cols[COLLECTIONS.EXTERNAL_ORDER_INDEX] ?? []).filter((d) =>
      String(d._id ?? "").startsWith("douyin_online:760010000000000"),
    );
    assert.equal(gbPersisted.length, 500, `Expected 500 persisted GB18030 orders, got ${gbPersisted.length}`);

    results.case1_gb18030_500 = {
      byteLength: gb18030Bytes.byteLength,
      utf8FatalRejected: utf8Rejected,
      sharedRowCount: sharedBundle.rowCount,
      adminRowCount: adminParsed.rows.length,
      persistedCount: gbPersisted.length,
      rareNamesVerified: ["张喆", "李镕", "王䶮"],
      fullwidthYuanPaidFen: 12850,
    };
    console.log("  [C2.1 PASS] 500-row real GB18030 CSV:", JSON.stringify(results.case1_gb18030_500));
  }

  // --------------------------------------------------------------------------
  // Case 2: Corrupted Excel scientific-notation order IDs -> Fail-Closed
  // --------------------------------------------------------------------------
  {
    const sciId = "6.95123E+18";
    const truncId = "6951234567890120000";
    assert.equal(isCorruptedExcelOrderId(sciId), true);
    assert.equal(isCorruptedExcelOrderId(truncId), true);

    const badCsv = [
      "子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
      `${sciId},TZ-SASA-01,1,58.00,浙江省,杭州市,周*,138****1111`,
      `${truncId},TZ-SASA-01,1,58.00,浙江省,杭州市,吴*,138****2222`,
    ].join("\n");

    const sharedBad = parseDouyinSpreadsheetBuffer(Buffer.from(badCsv, "utf8"), "bad_excel_ids.csv");
    assert.equal(sharedBad.orderRows?.length ?? 0, 0, "Shared parser must reject scientific/truncated IDs");
    assert.equal(sharedBad.warnings.length, 2);

    const adminBad = mapDouyinOrderRows(parseCsvText(badCsv));
    assert.equal(adminBad.rows.length, 0, "Admin parser must Fail-Closed with 0 rows");
    assert.equal(adminBad.errors.length, 2);

    // Server-side guard on real :3897 /wxtz-api
    const rawBadRows = [
      { externalOrderId: sciId, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "周*", maskedPhone: "138****1111" },
      { externalOrderId: truncId, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "吴*", maskedPhone: "138****2222" },
    ];
    const previewRes = await callCloudApi<{ valid: boolean; blockingErrors: string[] }>(
      dev.apiUrl,
      "admin.previewDouyinCsv",
      { orderRows: rawBadRows, refundRows: [], confirmZeroRefundsToday: true },
      adminToken,
    );
    assert.equal(previewRes.ok, true);
    assert.equal(previewRes.data?.valid, false);
    assert.ok((previewRes.data?.blockingErrors?.length ?? 0) >= 2);

    const commitRes = await callCloudApi(
      dev.apiUrl,
      "admin.commitDouyinCsv",
      { orderRows: rawBadRows, refundRows: [], confirmZeroRefundsToday: true },
      adminToken,
    );
    assert.equal(commitRes.ok, false, "Server commit must reject corrupted Excel IDs");
    assert.equal(commitRes.code, "VALIDATION_ERROR");

    results.case2_corrupted_excel_ids = {
      sharedRejectedCount: sharedBad.warnings.length,
      adminRejectedCount: adminBad.errors.length,
      serverBlocked: !commitRes.ok && commitRes.code === "VALIDATION_ERROR",
    };
    console.log("  [C2.2 PASS] Corrupted Excel scientific/truncated order IDs:", JSON.stringify(results.case2_corrupted_excel_ids));
  }

  // --------------------------------------------------------------------------
  // Case 3: 4-child partial refund split under 1 parent order
  // --------------------------------------------------------------------------
  {
    const parentId = "7700100000000000001";
    const childIds = [`${parentId}_1`, `${parentId}_2`, `${parentId}_3`, `${parentId}_4`];
    const fourChildren = childIds.map((cid) => ({
      externalOrderId: cid,
      parentExternalOrderId: parentId,
      skuCode: "TZ-SASA-01",
      qty: 1,
      paidFen: 5800,
      province: "浙江省",
      city: "杭州市",
      maskedName: "林*",
      maskedPhone: "138****4411",
    }));

    const importRes = await callCloudApi<{ createdPackages: number; mergedOrders: number }>(
      dev.apiUrl,
      "admin.commitDouyinCsv",
      { orderRows: fourChildren, refundRows: [], confirmZeroRefundsToday: true },
      adminToken,
    );
    assert.equal(importRes.ok, true, `4-child import failed: ${importRes.message}`);
    assert.equal(importRes.data?.createdPackages, 1, "All 4 children of same buyer must merge into 1 package");
    assert.equal(importRes.data?.mergedOrders, 3, "3 sibling children must merge into initial confirming package");

    // Partial refund ONLY child #2
    const refundRes = await callCloudApi<{ cancelledPreMake: number }>(
      dev.apiUrl,
      "admin.commitDouyinCsv",
      {
        orderRows: [],
        refundRows: [
          {
            externalOrderId: childIds[1]!,
            refundStatus: "refunded",
            stage: "confirmed",
            reason: "买家仅退第 2 件子单",
          },
        ],
        confirmZeroRefundsToday: false,
      },
      adminToken,
    );
    assert.equal(refundRes.ok, true, `Partial refund commit failed: ${refundRes.message}`);
    assert.equal(refundRes.data?.cancelledPreMake, 1);

    const cards = await Promise.all(
      childIds.map((cid) =>
        callCloudApi<{ found: boolean; packageId?: string; packageStatus?: string }>(
          dev.apiUrl,
          "admin.lookupOrderFulfillmentCard",
          { externalOrderId: cid },
          adminToken,
        ),
      ),
    );
    const c1Card = cards[0]!.data!;
    const c2Card = cards[1]!.data!;
    const c3Card = cards[2]!.data!;
    const c4Card = cards[3]!.data!;

    assert.equal(c2Card.packageStatus, "cancelled_full", "Refunded child #2 must split into cancelled_full package");
    assert.equal(c1Card.packageStatus, "confirming", "Sibling child #1 must remain active confirming");
    assert.equal(c3Card.packageStatus, "confirming", "Sibling child #3 must remain active confirming");
    assert.equal(c4Card.packageStatus, "confirming", "Sibling child #4 must remain active confirming");
    assert.notEqual(c2Card.packageId, c1Card.packageId, "Refunded child must be detached to a separate package");
    assert.equal(c1Card.packageId, c3Card.packageId, "Remaining siblings stay in original merged package");
    assert.equal(c1Card.packageId, c4Card.packageId, "Remaining siblings stay in original merged package");

    const cols = readDbCollections(dev.dbFile);
    const survivingPkg = (cols[COLLECTIONS.ORDER_PACKAGES] ?? []).find((p) => p._id === c1Card.packageId);
    assert.ok(survivingPkg, "Surviving package must exist in DB");
    assert.deepEqual(survivingPkg.externalOrderIds, [childIds[0], childIds[2], childIds[3]]);

    results.case3_four_child_partial_refund = {
      parentId,
      refundedChildStatus: c2Card.packageStatus,
      survivingPackageId: c1Card.packageId,
      survivingChildren: survivingPkg.externalOrderIds,
    };
    console.log("  [C2.3 PASS] 4-child partial refund split:", JSON.stringify(results.case3_four_child_partial_refund));
  }

  // --------------------------------------------------------------------------
  // Case 4: Unknown future aftersale status code (999 / "平台仲裁中" + "未来未知状态_999")
  // --------------------------------------------------------------------------
  {
    // 4a: Status code 999 with "平台仲裁中" -> classified as active confirmed refunding (never dropped!)
    const arbitrationJson = parseDoudianAftersaleListJson({
      data: {
        items: [
          {
            order_info: { sku_order_id: "7700999000000000001" },
            after_sale_info: { after_sale_status: 999, after_sale_status_desc: "平台仲裁中" },
          },
        ],
      },
    });
    assert.equal(arbitrationJson.rows.length, 1);
    assert.equal(arbitrationJson.rows[0]!.refundStatus, "refunding");
    assert.equal(arbitrationJson.rows[0]!.stage, "confirmed");
    assert.equal(arbitrationJson.skippedClosedCount, 0);

    // 4b: Unknown future status code 999 with unrecognized text -> Fail-Closed halt in JSON driver & CSV parsers
    const unknownJson = parseDoudianAftersaleListJson({
      data: {
        items: [
          {
            order_info: { sku_order_id: "7700999000000000002" },
            after_sale_info: { after_sale_status: 999, after_sale_status_desc: "平台未来未知态_999" },
          },
        ],
      },
    });
    assert.equal(unknownJson.unrecognizedStatusCount, 1);
    assert.equal(unknownJson.rows.length, 0);
    assert.equal(unknownJson.skippedClosedCount, 0);

    const unknownCsv = [
      "售后单号,子订单编号,售后状态,售后原因",
      "AS9990001,7700999000000000002,平台未来未知态_999,未知原因",
    ].join("\n");
    const sharedUnknown = parseDouyinSpreadsheetBuffer(Buffer.from(unknownCsv, "utf8"), "refunds_unknown.csv");
    assert.equal(sharedUnknown.kind, "refunds");
    assert.equal(sharedUnknown.refundRows?.length ?? 0, 0);
    assert.equal(sharedUnknown.warnings.length, 1);

    const adminUnknown = mapDouyinRefundRows(parseCsvText(unknownCsv));
    assert.equal(adminUnknown.rows.length, 0);
    assert.equal(adminUnknown.errors.length, 1);

    // Driver-level Fail-Closed halt check on unrecognized status code 999
    const unknownDriverTransport = createBaseMockTransport({
      async capturePassiveJson(params) {
        if (params.directFetchKind === "aftersaleList" || params.pageUrl.includes("/aftersale")) {
          return {
            pageUrl: params.pageUrl,
            finalUrl: params.pageUrl,
            authRedirected: false,
            captchaDetected: false,
            captureMethod: "direct_fetch",
            responses: [
              {
                url: "https://fxg.jinritemai.com/after_sale/pc/list",
                status: 200,
                body: {
                  err_no: 0,
                  data: {
                    items: [
                      {
                        order_info: { sku_order_id: "7700999000000000002" },
                        after_sale_info: { after_sale_status: 999, after_sale_status_desc: "平台未来未知态_999" },
                      },
                    ],
                    total: 1,
                  },
                },
              },
            ],
            pagesCaptured: 1,
            truncated: false,
            stopReason: "completed",
          };
        }
        return {
          pageUrl: params.pageUrl,
          finalUrl: params.pageUrl,
          authRedirected: false,
          captchaDetected: false,
          captureMethod: "direct_fetch",
          responses: [
            {
              url: "https://fxg.jinritemai.com/api/order/searchlist",
              status: 200,
              body: { err_no: 0, data: [], total: 0 },
            },
          ],
          pagesCaptured: 1,
          truncated: false,
          stopReason: "completed",
        };
      },
    });
    const probeDriver = new DoudianEgoCdpDriver({ transport: unknownDriverTransport });
    let driverHaltedMsg = "";
    try {
      await probeDriver.pullOrdersAndAftersales({ forceFull: true });
    } catch (err) {
      driverHaltedMsg = err instanceof Error ? err.message : String(err);
    }
    assert.match(driverHaltedMsg, /未识别状态|Fail-Closed/, `Driver must Fail-Closed on unknown status 999, got: ${driverHaltedMsg}`);

    results.case4_unknown_aftersale_status = {
      arbitration999ClassifiedAs: `${arbitrationJson.rows[0]!.refundStatus}/${arbitrationJson.rows[0]!.stage}`,
      unknownJsonFlaggedCount: unknownJson.unrecognizedStatusCount,
      csvWarnings: sharedUnknown.warnings.length,
      adminErrors: adminUnknown.errors.length,
      driverFailClosedHalted: Boolean(driverHaltedMsg),
    };
    console.log("  [C2.4 PASS] Unknown future aftersale status:", JSON.stringify(results.case4_unknown_aftersale_status));
  }

  // --------------------------------------------------------------------------
  // Case 5: Weight-difference positive adjustment + cancelled-waybill negative reversal bills
  // --------------------------------------------------------------------------
  {
    const billOrderId = "DY_SEED_READY_01";
    const trackNo = "YT998877665544";

    const logRes = await callCloudApi<{ shippedUpdated: number }>(
      dev.apiUrl,
      "admin.importDouyinLogistics",
      {
        rows: [
          {
            externalOrderId: billOrderId,
            trackingNo: trackNo,
            carrierCode: "yuantong",
            pickedUpAtMs: Date.now() - 3600_000,
          },
        ],
      },
      adminToken,
    );
    assert.equal(logRes.ok, true, `Logistics import for ${billOrderId} failed: ${logRes.message}`);
    assert.equal(logRes.data?.shippedUpdated, 1, "Ready-to-ship seed package must advance to shipped with ShipmentDoc");

    // JSON parser cancelled-waybill negative reversal check
    const cancelledBillJson = parseDoudianShippingBillJson({
      data: {
        list: [
          {
            id: "CANCEL_REV_01",
            logisticsNo: "YT000000000001",
            settlementAmount: "-5.50",
            extendMap: { charge_node: "Order_Canceled" },
          },
        ],
      },
    });
    assert.equal(cancelledBillJson.cancelledRefundRowsSkipped, 1);
    assert.equal(cancelledBillJson.bills.length, 0);

    // CSV bill with base freight (+5.50) + weight-difference positive adjustment (+2.30) + partial reversal (-1.50) = net 630 Fen
    const billCsv = [
      "账单编号,运单号,费用项,结算金额(元),计费时间",
      `BL_BASE_01,${trackNo},基础运费,5.50,2026-12-09 10:00:00`,
      `BL_WEIGHT_02,${trackNo},续重尾差,+2.30,2026-12-09 14:00:00`,
      `BL_REV_03,${trackNo},取消冲红,-1.50,2026-12-09 16:00:00`,
    ].join("\n");
    const parsedBills = parseDouyinSpreadsheetBuffer(Buffer.from(billCsv, "utf8"), "shipping_bills_fuzz.csv");
    assert.equal(parsedBills.kind, "shipping_bills");
    assert.equal(parsedBills.warnings.length, 0);
    assert.deepEqual(
      parsedBills.shippingBillRows?.map((b) => b.totalCostFen),
      [550, 230, -150],
    );

    // First reconcile
    const rec1 = await callCloudApi<{ updatedCount: number; notFoundTrackingNos: string[] }>(
      dev.apiUrl,
      "admin.reconcileDouyinShippingBills",
      { bills: parsedBills.shippingBillRows },
      adminToken,
    );
    assert.equal(rec1.ok, true, `Shipping bill reconcile #1 failed: ${rec1.message}`);
    assert.equal(rec1.data?.updatedCount, 1);
    assert.equal(rec1.data?.notFoundTrackingNos.length, 0);

    const colsAfter1 = readDbCollections(dev.dbFile);
    const shipAfter1 = (colsAfter1[COLLECTIONS.SHIPMENTS] ?? []).find((s) => s.trackingNo === trackNo);
    assert.equal(shipAfter1?.shippingCostFen, 630, `Expected exact net 630 Fen, got ${String(shipAfter1?.shippingCostFen)}`);

    // Second re-import -> strictly idempotent
    const rec2 = await callCloudApi<{ updatedCount: number }>(
      dev.apiUrl,
      "admin.reconcileDouyinShippingBills",
      { bills: parsedBills.shippingBillRows },
      adminToken,
    );
    assert.equal(rec2.ok, true);
    assert.equal(rec2.data?.updatedCount, 0, "Re-importing identical bills must be idempotent (updatedCount === 0)");

    const colsAfter2 = readDbCollections(dev.dbFile);
    const shipAfter2 = (colsAfter2[COLLECTIONS.SHIPMENTS] ?? []).find((s) => s.trackingNo === trackNo);
    assert.equal(shipAfter2?.shippingCostFen, 630, "Net Fen must remain exact 630 after idempotent re-import");

    results.case5_shipping_bill_arithmetic = {
      cancelledWaybillJsonSkipped: cancelledBillJson.cancelledRefundRowsSkipped,
      lineAmountsFen: [550, 230, -150],
      netPersistedFen: shipAfter2?.shippingCostFen,
      reimportUpdatedCount: rec2.data?.updatedCount,
    };
    console.log("  [C2.5 PASS] Weight-diff + negative reversal bills:", JSON.stringify(results.case5_shipping_bill_arithmetic));
  }

  // --------------------------------------------------------------------------
  // Case 6: 10KB buyer note with emojis, <script>alert(1)</script>, CSV formula prefix =CMD|...
  // --------------------------------------------------------------------------
  {
    const xssOrderId = "7700300000000000001";
    const formulaPrefix = `=CMD|' /C calc'!A0`;
    const xssSnippet = `<script>alert(1)</script>`;
    const emojiSnippet = "🧶✨🐻🎉手工定制包装请仔细检查";
    const filler = "编织细节备注_".repeat(560); // > 10KB UTF-8 bytes
    const hugeBuyerNote = `${formulaPrefix} | ${xssSnippet} | ${emojiSnippet} | ${filler}`;
    const noteBytes = Buffer.byteLength(hugeBuyerNote, "utf8");
    assert.ok(noteBytes >= 10_240, `Buyer note should be >= 10KB, got ${noteBytes} bytes`);

    const noteCsv = [
      "子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号,买家留言",
      [
        xssOrderId,
        "TZ-SASA-01",
        1,
        "58.00",
        "浙江省",
        "杭州市",
        "孙*",
        "138****6611",
        hugeBuyerNote,
      ]
        .map(csvEscape)
        .join(","),
    ].join("\n");

    const parsedNote = parseDouyinSpreadsheetBuffer(Buffer.from(noteCsv, "utf8"), "huge_note.csv");
    assert.equal(parsedNote.kind, "orders");
    assert.equal(parsedNote.warnings.length, 0);
    assert.equal(parsedNote.orderRows?.length, 1);
    const parsedBuyerNote = parsedNote.orderRows![0]!.buyerNote ?? "";
    assert.ok(Buffer.byteLength(parsedBuyerNote, "utf8") >= 10_000, "10KB buyer note must survive parsing without truncation crash");
    assert.ok(parsedBuyerNote.includes(xssSnippet), "XSS literal text should persist as raw data (escaped at render boundary)");
    assert.ok(parsedBuyerNote.includes("🧶✨🐻🎉"), "Emojis must survive parsing losslessly");
    assert.ok(!parsedBuyerNote.startsWith("=CMD"), "Leading CSV formula prefix '=' is neutralized by cleanCell");

    const commitNoteRes = await callCloudApi(
      dev.apiUrl,
      "admin.commitDouyinCsv",
      { orderRows: parsedNote.orderRows, refundRows: [], confirmZeroRefundsToday: true },
      adminToken,
    );
    assert.equal(commitNoteRes.ok, true, `10KB note commit failed: ${commitNoteRes.message}`);

    const cols = readDbCollections(dev.dbFile);
    const persistedPkg = (cols[COLLECTIONS.ORDER_PACKAGES] ?? []).find((p) =>
      Array.isArray(p.externalOrderIds) && p.externalOrderIds.includes(xssOrderId),
    );
    assert.ok(persistedPkg, "Package with 10KB buyerNote must be persisted");
    const persistedNote = String(persistedPkg.buyerNote ?? "");
    assert.ok(Buffer.byteLength(persistedNote, "utf8") >= 10_000);
    assert.ok(persistedNote.includes(xssSnippet) && persistedNote.includes("🧶✨🐻🎉"));

    results.case6_huge_note_xss_formula = {
      inputByteLength: noteBytes,
      persistedByteLength: Buffer.byteLength(persistedNote, "utf8"),
      formulaPrefixNeutralized: !persistedNote.startsWith("=CMD"),
      emojisPreserved: persistedNote.includes("🧶✨🐻🎉"),
      persistedCleanly: true,
    };
    console.log("  [C2.6 PASS] 10KB buyer note (emoji/XSS/formula):", JSON.stringify(results.case6_huge_note_xss_formula));
  }

  // --------------------------------------------------------------------------
  // Case 7: Truncated / corrupted ZIP bytes disguised as .xlsx -> Fail-Closed without crashing
  // --------------------------------------------------------------------------
  {
    const truncatedZip = new Uint8Array(64);
    // Real ZIP local file header magic PK\x03\x04 followed by truncated/corrupted garbage
    truncatedZip.set([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0xff, 0xfe, 0xde, 0xad, 0xbe, 0xef]);

    const sharedCorrupt = parseDouyinSpreadsheetBuffer(truncatedZip, "corrupted_disguised.xlsx");
    assert.equal(sharedCorrupt.kind, "unknown");
    assert.equal(sharedCorrupt.rowCount, 0);
    assert.ok(sharedCorrupt.warnings.length > 0, "Shared parser must return explicit Fail-Closed warning");

    let adminCorruptErr = "";
    try {
      await parseSpreadsheetBytes(truncatedZip);
    } catch (err) {
      adminCorruptErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(adminCorruptErr.length > 0, "Admin parseSpreadsheetBytes must reject corrupted .xlsx cleanly");

    results.case7_corrupted_xlsx_zip = {
      sharedKind: sharedCorrupt.kind,
      sharedWarning: sharedCorrupt.warnings[0],
      adminRejectedError: adminCorruptErr,
    };
    console.log("  [C2.7 PASS] Truncated/corrupted ZIP disguised as .xlsx:", JSON.stringify(results.case7_corrupted_xlsx_zip));
  }

  return results;
}

// ============================================================================
// Scenario C3 · Real `ego lite` Admin Console UI E2E ("wxtz-plan-c-admin-ui")
// ============================================================================
function resolveEgoBin(): string {
  if (process.env.WXTZ_EGO_BROWSER_BIN && fs.existsSync(process.env.WXTZ_EGO_BROWSER_BIN)) {
    return process.env.WXTZ_EGO_BROWSER_BIN;
  }
  return fs.existsSync(DEFAULT_EGO_BIN) ? DEFAULT_EGO_BIN : "ego-browser";
}

function runEgoBrowserScript<T>(
  scriptBody: string,
  outFile: string,
  opts: {
    timeoutMs?: number;
    env: NodeJS.ProcessEnv;
    onSpawn?: (child: ChildProcess | null) => void;
  },
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 150_000;
  const egoBin = resolveEgoBin();
  const wrapped = `;{\n${scriptBody}\n}\n`;
  return new Promise((resolve, reject) => {
    const child = spawn(egoBin, ["nodejs"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: opts.env,
    });
    opts.onSpawn?.(child);
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      reject(new Error(`ego-browser C3 script timed out after ${timeoutMs}ms. stderr=${stderr.slice(-500)}`));
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(timer);
      opts.onSpawn?.(null);
      reject(new Error(`Failed to spawn ${egoBin}: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      opts.onSpawn?.(null);
      if (fs.existsSync(outFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(outFile, "utf8")) as T;
          resolve(parsed);
          return;
        } catch (parseErr) {
          reject(new Error(`Failed to parse C3 ego-browser output: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`));
          return;
        }
      }
      reject(new Error(`ego-browser exited with code ${code ?? -1}. stderr=${stderr.trim().slice(-600)} stdout=${stdout.trim().slice(-600)}`));
    });
    child.stdin.end(wrapped, "utf8");
  });
}

async function closeDedicatedEgoSpace(childEnv: NodeJS.ProcessEnv): Promise<void> {
  const egoBin = resolveEgoBin();
  const outFile = path.join(os.tmpdir(), `wxtz-plan-c-ego-cleanup-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`);
  const scriptBody = `
const fs = await import("node:fs");
const SPACE_NAME = ${JSON.stringify(EGO_SPACE_NAME)};
const existing = await listTaskSpaces();
for (const s of existing) {
  if (s.name !== SPACE_NAME) continue;
  try {
    const t = s.ownership === "user"
      ? await claimTaskSpace(s.id)
      : s.ownership === "agentDelegatedToUser"
        ? await takeOverTaskSpace(s.id)
        : await taskSpace(s.id);
    await t.finish({ keep: [] });
  } catch {}
}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ok: true }), "utf8");
`;
  await new Promise<void>((resolve) => {
    const child = spawn(egoBin, ["nodejs"], { stdio: ["pipe", "pipe", "pipe"], env: childEnv });
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      try { fs.rmSync(outFile, { force: true }); } catch {}
      resolve();
    }, 12_000);
    child.on("error", () => {
      clearTimeout(timer);
      try { fs.rmSync(outFile, { force: true }); } catch {}
      resolve();
    });
    child.on("close", () => {
      clearTimeout(timer);
      try { fs.rmSync(outFile, { force: true }); } catch {}
      resolve();
    });
    child.stdin.end(`;{\n${scriptBody}\n}\n`, "utf8");
  });
}

async function runC3(
  dev: DevServerHandle,
  tmpRoot: string,
  c3WsToken: string,
  overridePath: string,
  active: PlanCActiveResources,
): Promise<Record<string, unknown>> {
  console.log(`\n=== [C3] Real ego lite Admin Console UI E2E (space: "${EGO_SPACE_NAME}") ===`);
  await resetDevServer(dev);

  const loginRes = await callCloudApi<{ token: string }>(dev.apiUrl, "admin.login", {
    passcode: ADMIN_PASSCODE,
    persistDevice: false,
    deviceLabel: "plan-c-c3-setup",
  });
  assert.equal(loginRes.ok, true, `C3 setup admin.login failed: ${loginRes.message}`);
  const setupAdminToken = loginRes.data!.token;

  // Prepare hot-folder with paired orders + refunds CSV (honoring Fail-Closed Jump 1+2 pairing)
  const hotFolderDir = path.join(tmpRoot, "c3-hotfolder");
  fs.mkdirSync(hotFolderDir, { recursive: true });
  const hotOrdersCsv = [
    "子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
    "7810000000000000001,TZ-SASA-01,1,58.00,浙江省,杭州市,陈*,138****7101",
    "7810000000000000002,TZ-SASA-01,1,58.00,江苏省,苏州市,杨*,138****7102",
    "7810000000000000003,TZ-SASA-01,1,58.00,上海市,上海市,黄*,138****7103",
  ].join("\n");
  const hotRefundsCsv = [
    "售后单号,子订单编号,售后状态,售后原因",
    "AS_C3_CLOSED_01,7810000000000009999,售后关闭,买家主动撤销",
  ].join("\n");
  fs.writeFileSync(path.join(hotFolderDir, "orders_hotfolder_c3.csv"), hotOrdersCsv, "utf8");
  fs.writeFileSync(path.join(hotFolderDir, "refunds_hotfolder_c3.csv"), hotRefundsCsv, "utf8");

  // Prepare 600-row Jump-1 orders CSV file for Admin Console CSV tab upload
  const c3CsvPrefix = "782000000000000";
  const c3OrdersCsvPath = path.join(tmpRoot, "c3_orders_600.csv");
  const csv600Lines = ["子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号"];
  for (let i = 1; i <= 600; i++) {
    const seq = String(i).padStart(4, "0");
    const phoneTail = String(3000 + (i % 6999)).padStart(4, "0");
    csv600Lines.push(`${c3CsvPrefix}${seq},TZ-SASA-01,1,58.00,浙江省,杭州市,织粉${seq},139****${phoneTail}`);
  }
  fs.writeFileSync(c3OrdersCsvPath, `${csv600Lines.join("\n")}\n`, "utf8");

  // Mock transport: first delta probe returns captchaDetected: true to trip riskPaused
  let tripCaptchaNext = true;
  const c3Transport = createBaseMockTransport({
    async runDeltaProbe(): Promise<DoudianDeltaProbeSnapshot> {
      const captcha = tripCaptchaNext;
      tripCaptchaNext = false;
      return {
        ok: !captcha,
        checkedAt: Date.now(),
        durationMs: 31,
        authRedirected: false,
        captchaDetected: captcha,
        stockUpOrders: 0,
        aftersaleWaitAuditCount: 0,
        aftersalePlatformAutoCount: 0,
        aftersaleAggregateTotal: 0,
        parcelTotal: 0,
        parcelAnomalyCount: 0,
      };
    },
  });

  const ws = createWorkstationServer({
    port: WORKSTATION_PORT,
    host: DEV_SERVER_HOST,
    transport: c3Transport,
    statePath: null,
    queuePath: null,
    dispatchCheckpointPath: null,
    workstationToken: c3WsToken,
    initialConfig: {
      cloudEndpointUrl: dev.apiUrl,
      cloudAdminToken: setupAdminToken,
      csvHotFolderDir: hotFolderDir,
      syncMode: "auto",
    },
  });

  await new Promise<void>((resolve, reject) => {
    ws.server.once("error", reject);
    ws.server.listen(WORKSTATION_PORT, DEV_SERVER_HOST, () => resolve());
  });
  active.ws = ws;

  try {
    // Trip riskPaused via public delta-probe path BEFORE opening the Admin Console UI
    await ws.engine.runDeltaProbe();
    const preSnap = ws.engine.getSnapshot();
    assert.equal(
      preSnap.riskPaused?.kind,
      "captcha",
      "Workstation :3887 must be in riskPaused (captcha) state before opening Admin Console UI",
    );

    const outFile = path.join(tmpRoot, "c3-ego-result.json");
    const wsStatusUrl = `http://${DEV_SERVER_HOST}:${WORKSTATION_PORT}/api/workstation/status`;
    const scriptBody = `
const fs = await import("node:fs");
const SPACE_NAME = ${JSON.stringify(EGO_SPACE_NAME)};
const ADMIN_URL = ${JSON.stringify(`${dev.baseUrl}/`)};
const API_URL = ${JSON.stringify(dev.apiUrl)};
const PASSCODE = ${JSON.stringify(ADMIN_PASSCODE)};
const WS_PORT = ${JSON.stringify(WORKSTATION_PORT)};
const WS_TOKEN = ${JSON.stringify(c3WsToken)};
const WS_STATUS_URL = ${JSON.stringify(wsStatusUrl)};
const ORDERS_CSV_PATH = ${JSON.stringify(c3OrdersCsvPath)};
const OUT_FILE = ${JSON.stringify(outFile)};

const existingSpaces = await listTaskSpaces();
const found = existingSpaces.find((s) => s.name === SPACE_NAME);
const task = !found
  ? await taskSpace(SPACE_NAME)
  : found.ownership === "user"
    ? await claimTaskSpace(found.id)
    : found.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(found.id)
      : await taskSpace(found.id);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ORDERS_CSV_TEXT = fs.readFileSync(ORDERS_CSV_PATH, "utf8");

try {
  const existingPages = await task.pages();
  const page = existingPages[0] ?? (await task.adopt((await task.tabs())[0].page));

  // Install pre-document instrumentation & isolated workstation redirection via CDP
  await page.cdp("Page.enable");
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: \`
      (function () {
        const wsPort = \${JSON.stringify(WS_PORT)};
        const wsToken = \${JSON.stringify(WS_TOKEN)};
        window.__c3PageErrors = [];
        window.__c3ConsoleErrors = [];
        window.__c3CommitChunks = [];
        window.addEventListener("error", (ev) => {
          window.__c3PageErrors.push(String(ev.message || ev.error || "window error"));
        });
        window.addEventListener("unhandledrejection", (ev) => {
          window.__c3PageErrors.push(String(ev.reason || "unhandledrejection"));
        });
        const origConsoleErr = console.error.bind(console);
        console.error = function (...args) {
          const text = args.map((a) => (typeof a === "string" ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(" ");
          if (!/favicon\\.ico/i.test(text)) {
            window.__c3ConsoleErrors.push(text);
          }
          return origConsoleErr(...args);
        };
        try {
          localStorage.setItem("wxtz_ws_token", wsToken);
          localStorage.removeItem("wxtz_admin_jwt_v2");
          sessionStorage.removeItem("wxtz_admin_jwt_v2");
          localStorage.removeItem("wxtz_admin_endpoint_v2");
          sessionStorage.removeItem("wxtz_admin_endpoint_v2");
        } catch {}

        const OrigWS = window.WebSocket;
        window.WebSocket = function (url, protocols) {
          const nextUrl = String(url).replace("127.0.0.1:3881", "127.0.0.1:" + wsPort);
          return protocols !== undefined ? new OrigWS(nextUrl, protocols) : new OrigWS(nextUrl);
        };
        window.WebSocket.prototype = OrigWS.prototype;
        Object.assign(window.WebSocket, OrigWS);

        const origFetch = window.fetch.bind(window);
        window.fetch = function (input, init) {
          const rawUrl = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
          if (rawUrl.endsWith("/__dev/bootstrap") || rawUrl.includes("/__dev/bootstrap?")) {
            return Promise.resolve(
              new Response(JSON.stringify({ ok: true, mode: "passcode-required" }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              }),
            );
          }
          if (rawUrl.includes("/wxtz-api") && init && typeof init.body === "string") {
            try {
              const parsed = JSON.parse(init.body);
              if (parsed.action === "admin.commitDouyinCsv") {
                window.__c3CommitChunks.push({
                  orderCount: Array.isArray(parsed.payload?.orderRows) ? parsed.payload.orderRows.length : 0,
                  refundCount: Array.isArray(parsed.payload?.refundRows) ? parsed.payload.refundRows.length : 0,
                  confirmZero: Boolean(parsed.payload?.confirmZeroRefundsToday),
                });
              }
            } catch {}
          }
          if (rawUrl.includes("127.0.0.1:3881")) {
            const rewritten = rawUrl.replace("127.0.0.1:3881", "127.0.0.1:" + wsPort);
            if (input instanceof Request) {
              return origFetch(new Request(rewritten, input), init);
            }
            return origFetch(rewritten, init);
          }
          return origFetch(input, init);
        };
      })();
    \`,
  });

  const fetchWsStatus = async () => {
    const res = await fetch(WS_STATUS_URL, { headers: { "X-Workstation-Token": WS_TOKEN } });
    const json = await res.json();
    return json.data;
  };
  const waitWsCondition = async (pred, timeoutMs, desc) => {
    const end = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < end) {
      last = await fetchWsStatus();
      if (pred(last)) return last;
      await sleep(150);
    }
    throw new Error("Timed out waiting for workstation condition: " + desc + " last=" + JSON.stringify(last?.config || {}));
  };
  const waitEval = async (fn, arg, timeoutMs, desc) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const val = (arg === undefined ? await page.evaluate(fn).catch(() => null) : await page.evaluate(fn, arg).catch(() => null));
      if (val) return val;
      await sleep(120);
    }
    const diag = await page.evaluate(() => ({
      href: location.href,
      title: document.title,
      readyState: document.readyState,
      authOpen: Boolean(document.getElementById("authModal")?.open),
      hasPasscode: Boolean(document.getElementById("inpAuthPasscode")),
      hasRiskBanner: Boolean(document.getElementById("wsRiskPausedAlert")),
      pageErrors: window.__c3PageErrors || [],
      consoleErrors: window.__c3ConsoleErrors || [],
      bodyHead: String(document.body?.innerText || "").slice(0, 300),
    })).catch((e) => ({ diagErr: String(e) }));
    throw new Error("Timed out waiting for DOM condition: " + desc + " diag=" + JSON.stringify(diag));
  };

  // Step 2: Open Admin Console
  await page.goto(ADMIN_URL, { timeout: 30000 });

  // Step 3: Log in with dev admin passcode
  await waitEval(() => Boolean(document.querySelector("#authModal[open] #inpAuthPasscode")), undefined, 15000, "authModal open");
  await page.evaluate(({ apiUrl, passcode }) => {
    const setVal = (sel, val) => {
      const el = document.querySelector(sel);
      if (!el) throw new Error("Missing element: " + sel);
      el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    setVal("#inpAuthEndpoint", apiUrl);
    setVal("#inpAuthPasscode", passcode);
    document.querySelector("#btnAdminLoginSubmit")?.click();
  }, { apiUrl: API_URL, passcode: PASSCODE });
  await waitEval(() => !document.getElementById("authModal")?.open, undefined, 15000, "authModal closed after login");

  // Wait for workstation WS online + live RISK_PAUSED banner
  const bannerText = await waitEval(() => {
    const el = document.getElementById("wsRiskPausedAlert");
    return el ? (el.innerText || el.textContent || "").trim() : "";
  }, undefined, 15000, "wsRiskPausedAlert visible");
  if (!/RISK_PAUSED/.test(bannerText) || !/(风控|验证)/.test(bannerText)) {
    throw new Error("RISK_PAUSED banner text mismatch: " + bannerText);
  }

  // Step 4: Click resume-risk-pause and verify banner clears + workstation riskPaused clears
  await sleep(200);
  await page.evaluate(() => {
    const btn = document.querySelector('button[data-ws-action="resume-risk-pause"]');
    if (!btn) throw new Error("Missing resume-risk-pause button");
    btn.click();
  });
  await waitEval(() => !document.getElementById("wsRiskPausedAlert"), undefined, 15000, "wsRiskPausedAlert cleared");
  const afterResumeSnap = await waitWsCondition((d) => !d?.riskPaused, 10000, "riskPaused cleared");

  // Step 5: Change syncMode to scheduled_csv and back to auto
  await waitEval(() => {
    const sel = document.getElementById("selWsSyncMode");
    return Boolean(sel && !sel.disabled);
  }, undefined, 10000, "selWsSyncMode enabled");
  await sleep(200);
  await page.evaluate(() => {
    const sel = document.getElementById("selWsSyncMode");
    sel.value = "scheduled_csv";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const afterScheduledSnap = await waitWsCondition((d) => d?.config?.syncMode === "scheduled_csv", 10000, "syncMode=scheduled_csv");
  await sleep(200);
  await page.evaluate(() => {
    const sel = document.getElementById("selWsSyncMode");
    sel.value = "auto";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const afterAutoSnap = await waitWsCondition((d) => d?.config?.syncMode === "auto", 10000, "syncMode=auto");

  // Step 6: Click hot-folder scan button and verify clean ingest
  await sleep(200);
  await page.evaluate(() => {
    const btn = document.querySelector('button[data-ws-action="scan-hotfolder"]');
    if (!btn) throw new Error("Missing scan-hotfolder button");
    btn.click();
  });
  const afterScanSnap = await waitWsCondition(
    (d) => Boolean(d?.lastHotFolderScan && Array.isArray(d.lastHotFolderScan.ingestedFiles) && d.lastHotFolderScan.ingestedFiles.length >= 2),
    15000,
    "hotFolderScan completed",
  );

  // Step 7: Navigate to CSV tab, upload 600-row orders CSV, observe 3 sequential chunks <= 250
  await sleep(200);
  await page.evaluate(() => {
    const tab = document.querySelector('button[data-tab="csv"]');
    if (!tab) throw new Error("Missing csv tab button");
    tab.click();
  });
  await waitEval(() => Boolean(document.getElementById("csvOrderFile")), undefined, 10000, "csvOrderFile visible");
  await page.evaluate(({ csvText }) => {
    const inp = document.getElementById("csvOrderFile");
    const dt = new DataTransfer();
    dt.items.add(new File([csvText], "c3_orders_600.csv", { type: "text/csv" }));
    inp.files = dt.files;
    inp.dispatchEvent(new Event("change", { bubbles: true }));
  }, { csvText: ORDERS_CSV_TEXT });
  await waitEval(
    () => (document.querySelector('label[for="csvOrderFile"]')?.textContent || "").includes("600 行"),
    undefined,
    15000,
    "csvOrderFile parsed 600 rows",
  );
  await sleep(200);
  await page.evaluate(() => {
    window.__c3CommitChunks = [];
    const chk = document.getElementById("chkZeroRefund");
    if (!chk.checked) {
      chk.checked = true;
      chk.dispatchEvent(new Event("change", { bubbles: true }));
    }
    const btn = document.querySelector('button[data-csv-op="step12"]');
    if (!btn) throw new Error("Missing step12 button");
    btn.click();
  });
  const csvSummaryText = await waitEval(() => {
    const boxes = [...document.querySelectorAll(".transparent-box")];
    const hit = boxes.map((b) => (b.textContent || "").trim()).find((t) => t.includes("预检通过 600 行") && t.includes("正式建包 600 个"));
    return hit || "";
  }, undefined, 45000, "csv 600 rows committed");

  const pageTelemetry = await page.evaluate(() => ({
    commitChunks: window.__c3CommitChunks || [],
    pageErrors: window.__c3PageErrors || [],
    consoleErrors: window.__c3ConsoleErrors || [],
  }));

  const out = {
    ok: true,
    bannerText: bannerText.trim(),
    riskPausedAfterResume: Boolean(afterResumeSnap.riskPaused),
    syncModeTransitions: [afterScheduledSnap.config?.syncMode, afterAutoSnap.config?.syncMode],
    hotFolderScan: {
      ingestedFiles: afterScanSnap.lastHotFolderScan?.ingestedFiles?.length ?? 0,
      committedOrders: afterScanSnap.lastHotFolderScan?.committedOrders ?? 0,
      errors: afterScanSnap.lastHotFolderScan?.errors ?? [],
    },
    csvSummaryText,
    commitChunks: pageTelemetry.commitChunks,
    pageErrors: pageTelemetry.pageErrors,
    consoleErrors: pageTelemetry.consoleErrors,
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2), "utf8");
} finally {
  await task.finish({ keep: [] });
}
`;

    active.egoSpaceTouched = true;
    const c3Res = await runEgoBrowserScript<{
      ok: boolean;
      bannerText: string;
      riskPausedAfterResume: boolean;
      syncModeTransitions: string[];
      hotFolderScan: { ingestedFiles: number; committedOrders: number; errors: string[] };
      csvSummaryText: string;
      commitChunks: Array<{ orderCount: number; refundCount: number; confirmZero: boolean }>;
      pageErrors: string[];
      consoleErrors: string[];
    }>(scriptBody, outFile, {
      env: buildIsolatedEnv(process.env, {
        WXTZ_OVERRIDE_PATH: overridePath,
        WXTZ_WORKSTATION_TOKEN: c3WsToken,
      }),
      onSpawn: (child) => {
        active.egoChild = child;
      },
    });

    assert.equal(c3Res.ok, true);
    assert.equal(c3Res.pageErrors.length, 0, `Uncaught page errors: ${c3Res.pageErrors.join(" | ")}`);
    assert.equal(c3Res.consoleErrors.length, 0, `Browser console errors: ${c3Res.consoleErrors.join(" | ")}`);
    assert.equal(c3Res.riskPausedAfterResume, false, "riskPaused must be false after clicking resume-risk-pause");
    assert.equal(Boolean(ws.engine.getSnapshot().riskPaused), false, "Workstation engine riskPaused must be cleared");
    assert.deepEqual(c3Res.syncModeTransitions, ["scheduled_csv", "auto"]);
    assert.equal(c3Res.hotFolderScan.ingestedFiles, 2);
    assert.equal(c3Res.hotFolderScan.committedOrders, 3);
    assert.equal(c3Res.hotFolderScan.errors.length, 0);

    const chunkCounts = c3Res.commitChunks.map((c) => c.orderCount);
    assert.deepEqual(
      chunkCounts,
      [250, 250, 100],
      `Expected 3 sequential chunks [250, 250, 100], got ${JSON.stringify(chunkCounts)}`,
    );

    // Independent DB check for 600 UI-uploaded orders + 3 hot-folder orders
    const cols = readDbCollections(dev.dbFile);
    const uiOrders = (cols[COLLECTIONS.EXTERNAL_ORDER_INDEX] ?? []).filter((d) =>
      String(d._id ?? "").startsWith(`douyin_online:${c3CsvPrefix}`),
    );
    assert.equal(uiOrders.length, 600, `Expected 600 UI-committed orders in DB, got ${uiOrders.length}`);

    const summary = {
      spaceName: EGO_SPACE_NAME,
      riskPausedCleared: !c3Res.riskPausedAfterResume,
      syncModeTransitions: c3Res.syncModeTransitions,
      hotFolderScan: c3Res.hotFolderScan,
      csvUploadChunkSizes: chunkCounts,
      uiCommittedOrdersInDb: uiOrders.length,
      pageErrors: c3Res.pageErrors.length,
      consoleErrors: c3Res.consoleErrors.length,
    };
    console.log("  [C3 PASS] Real ego lite Admin Console UI E2E:", JSON.stringify(summary));
    return summary;
  } finally {
    if (active.ws === ws) active.ws = null;
    ws.wsHub.closeAll();
    await Promise.resolve(ws.closeTransport?.());
    await new Promise<void>((resolve) => ws.server.close(() => resolve()));
  }
}

async function main(): Promise<void> {
  const selected = parseSelectedScenarios(process.argv.slice(2));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-plan-c-"));
  const c3WsToken = `plan-c3-ws-${crypto.randomBytes(12).toString("hex")}`;
  const overridePath = path.join(tmpRoot, "locators.override.json");
  const devDataDir = path.join(tmpRoot, "dev-data");
  let dev: DevServerHandle | undefined;
  const active: PlanCActiveResources = {
    ws: null,
    chaosProxy: null,
    egoChild: null,
    egoSpaceTouched: false,
  };

  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (fromSignal = false): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (active.egoChild && active.egoChild.exitCode === null) {
        try { active.egoChild.kill("SIGTERM"); } catch {}
        active.egoChild = null;
      }
      if (active.ws) {
        const wsHandle = active.ws;
        active.ws = null;
        try { wsHandle.wsHub.closeAll(); } catch {}
        await Promise.resolve(wsHandle.closeTransport?.()).catch(() => {});
        await new Promise<void>((resolve) => {
          try { wsHandle.server.close(() => resolve()); } catch { resolve(); }
        });
      }
      if (active.chaosProxy) {
        const proxyHandle = active.chaosProxy;
        active.chaosProxy = null;
        await proxyHandle.close().catch(() => {});
      }
      if (dev) {
        const devHandle = dev;
        dev = undefined;
        await devHandle.stop().catch(() => {});
      }
      if (fromSignal && active.egoSpaceTouched) {
        await closeDedicatedEgoSpace(
          buildIsolatedEnv(process.env, {
            WXTZ_OVERRIDE_PATH: overridePath,
            WXTZ_WORKSTATION_TOKEN: c3WsToken,
          }),
        ).catch(() => {});
      }
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    })();
    return cleanupPromise;
  };

  const onSigInt = () => {
    console.warn("[PLAN C] Received SIGINT, cleaning up dev-server, ws, chaosProxy, and ego space...");
    void cleanup(true).finally(() => process.exit(130));
  };
  const onSigTerm = () => {
    console.warn("[PLAN C] Received SIGTERM, cleaning up dev-server, ws, chaosProxy, and ego space...");
    void cleanup(true).finally(() => process.exit(143));
  };
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  try {
    dev = await startIsolatedDevServer(devDataDir, c3WsToken, overridePath);
    const report: Record<string, unknown> = {
      ok: true,
      scenariosRun: [...selected],
      ports: {
        devServer: DEV_SERVER_PORT,
        chaosProxy: CHAOS_PROXY_PORT,
        workstation: WORKSTATION_PORT,
      },
    };

    if (selected.has("c1")) {
      report.c1 = await runC1(dev, tmpRoot, active);
    }
    if (selected.has("c2")) {
      report.c2 = await runC2(dev);
    }
    if (selected.has("c3")) {
      report.c3 = await runC3(dev, tmpRoot, c3WsToken, overridePath, active);
    }

    console.log("\n=== PLAN C SUMMARY ===");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    await cleanup(false);
  }
}

main().catch((err: unknown) => {
  console.error("\n[PLAN C FAILED]", err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});

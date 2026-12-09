import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  type ChannelDriverKind,
  type DoudianListingDraftSpec,
  type StockSyncTarget,
  type WeaverAddressSyncAction,
} from "@wxtz/shared";
import { loadEffectiveLocators } from "./ariaHealer.ts";
import { WorkstationAutopilotEngine, type WorkstationConfig } from "./autopilotEngine.ts";
import { SalesChannelAdapter } from "./channelRouter.ts";
import { DoudianEgoCdpDriver, type WorkstationCloudClient } from "./drivers/egoCdpDriver.ts";
import { DoudianOpenApiDriver, type DoudianOpenApiConfig } from "./drivers/openApiDriver.ts";
import { createEgoCliTransport, type EgoBrowserTransport } from "./egoDriver.ts";
import { loadWorkstationState, saveWorkstationState } from "./stateStore.ts";
import { WorkstationTaskQueue, type WorkstationTaskKind } from "./taskQueue.ts";
import { MinimalWsHub } from "./wsServer.ts";
import { generateProductImportXlsx, generateStockUpdateXlsx } from "./xlsxFallback.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const DEFAULT_OVERRIDE_PATH = path.join(REPO_ROOT, ".local-dev", "locators.override.json");
const DEFAULT_STATE_PATH = path.join(REPO_ROOT, ".local-dev", "workstation-state.json");

export interface WorkstationServerOptions {
  port?: number;
  host?: string;
  transport?: EgoBrowserTransport;
  cloudClient?: WorkstationCloudClient;
  openApiConfig?: DoudianOpenApiConfig;
  initialConfig?: Partial<WorkstationConfig>;
  overridePath?: string;
  /** Atomic 0600 local persistence file for workstation config & learned SKU-productId map. Pass null to disable. */
  statePath?: string | null;
  queuePath?: string | null;
  waybillRetryDelaysMs?: readonly number[];
}

function createHttpCloudClient(opts: {
  getEndpoint: () => string;
  getToken: () => string;
  getDeviceId: () => string;
  getRefreshToken: () => string;
  onTokenRefreshed: (next: { token: string; refreshToken?: string; deviceId?: string }) => void;
}): WorkstationCloudClient {
  let inflightRefresh: Promise<string | null> | null = null;
  const callOnce = async <T>(endpoint: string, token: string, action: string, payload: Record<string, unknown>) => {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ action, adminToken: token, payload }),
      signal: AbortSignal.timeout(25_000),
    });
    return (await res.json()) as { ok?: boolean; data?: T; code?: string; message?: string };
  };

  const refreshSingleFlight = async (endpoint: string): Promise<string | null> => {
    if (inflightRefresh) return inflightRefresh;
    inflightRefresh = (async () => {
      const deviceId = opts.getDeviceId().trim();
      const refreshToken = opts.getRefreshToken().trim();
      if (!deviceId || !refreshToken) return null;
      const refreshed = await callOnce<{ token?: string; refreshToken?: string; deviceId?: string }>(
        endpoint,
        "",
        "admin.refreshSession",
        { deviceId, refreshToken },
      ).catch(() => null);
      const nextToken = typeof refreshed?.data?.token === "string" ? refreshed.data.token.trim() : "";
      if (!refreshed?.ok || !nextToken) return null;
      const nextRefresh = typeof refreshed.data?.refreshToken === "string" ? refreshed.data.refreshToken.trim() : undefined;
      const nextDevId = typeof refreshed.data?.deviceId === "string" ? refreshed.data.deviceId.trim() : deviceId;
      opts.onTokenRefreshed({ token: nextToken, ...(nextRefresh ? { refreshToken: nextRefresh } : {}), deviceId: nextDevId });
      return nextToken;
    })().finally(() => {
      inflightRefresh = null;
    });
    return inflightRefresh;
  };

  return {
    async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      const endpoint = opts.getEndpoint().trim();
      if (!endpoint) throw new Error("工作站尚未绑定云端后台地址");
      const token = opts.getToken().trim();
      let json = await callOnce<T>(endpoint, token, action, payload);
      if (!json.ok && json.code === "FORBIDDEN" && action !== "admin.refreshSession") {
        const nextToken = await refreshSingleFlight(endpoint);
        if (nextToken) {
          json = await callOnce<T>(endpoint, nextToken, action, payload);
        }
      }
      if (!json.ok) {
        throw new Error(`[${json.code ?? "CLOUD_ERR"}] ${json.message ?? "云端后台调用失败"}`);
      }
      return json.data as T;
    },
  };
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += buf.length;
    if (total > 10 * 1024 * 1024) throw new Error("请求体超过 10MB 上限");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("请求体必须为 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function isLoopbackHost(addr?: string): boolean {
  return !addr || addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

/** Explicit Origin allowlist preventing cross-site browser tabs from hijacking localhost :3881 HTTP/WS. */
export function isAllowedWorkstationOrigin(originHeader?: string): boolean {
  if (!originHeader) return true; // non-browser local CLI / Node fetch sends no Origin header
  const origin = originHeader.trim();
  if (!origin || origin === "null") return false;
  try {
    const u = new URL(origin);
    if (u.protocol === "chrome-extension:") return /^[a-p]{32}$/.test(u.hostname);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]") return true;
    if (u.protocol === "https:" && (u.hostname.endsWith(".tcloudbaseapp.com") || u.hostname.endsWith(".tcloudbase.com"))) {
      return true;
    }
    const extra = (process.env.WXTZ_WORKSTATION_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return extra.includes(origin);
  } catch {
    return false;
  }
}

export function createWorkstationServer(opts: WorkstationServerOptions = {}) {
  const overridePath = opts.overridePath ?? DEFAULT_OVERRIDE_PATH;
  const resolvedStatePath = opts.statePath !== undefined ? opts.statePath : (opts.transport ? null : DEFAULT_STATE_PATH);
  const persisted = loadWorkstationState(resolvedStatePath);
  const mergedInit: Partial<WorkstationConfig> = {
    ...(persisted.config ?? {}),
    ...(opts.initialConfig ?? {}),
  };

  let cloudEndpointUrl =
    mergedInit.cloudEndpointUrl ?? process.env.WXTZ_CLOUD_API_URL ?? "http://127.0.0.1:3880/wxtz-api";
  let cloudAdminToken = mergedInit.cloudAdminToken ?? process.env.WXTZ_ADMIN_TOKEN ?? "";
  let deviceId = mergedInit.deviceId ?? process.env.WXTZ_DEVICE_ID ?? "";
  let deviceRefreshToken = mergedInit.deviceRefreshToken ?? process.env.WXTZ_DEVICE_REFRESH_TOKEN ?? "";
  let learnedProductIdBySku: Record<string, string> = { ...(persisted.learnedProductIdBySku ?? {}) };
  let engineRef: WorkstationAutopilotEngine | undefined;

  const persistNow = (cfgOverride?: WorkstationConfig) => {
    saveWorkstationState(resolvedStatePath, {
      config: cfgOverride ?? engineRef?.getConfig() ?? {
        ...mergedInit,
        cloudEndpointUrl,
        cloudAdminToken,
        deviceId,
        deviceRefreshToken,
      },
      learnedProductIdBySku,
    });
  };

  const cloud = opts.cloudClient ?? createHttpCloudClient({
    getEndpoint: () => cloudEndpointUrl,
    getToken: () => cloudAdminToken,
    getDeviceId: () => deviceId,
    getRefreshToken: () => deviceRefreshToken,
    onTokenRefreshed: (next) => {
      cloudAdminToken = next.token;
      if (next.refreshToken) deviceRefreshToken = next.refreshToken;
      if (next.deviceId) deviceId = next.deviceId;
      if (engineRef) {
        engineRef.updateConfig({
          cloudAdminToken: next.token,
          ...(next.refreshToken ? { deviceRefreshToken: next.refreshToken } : {}),
          ...(next.deviceId ? { deviceId: next.deviceId } : {}),
        });
      } else {
        persistNow();
      }
    },
  });
  const transport = opts.transport ?? createEgoCliTransport({ spaceName: "wxtz-doudian-workstation" });
  const locators = loadEffectiveLocators(overridePath);

  const egoDriver = new DoudianEgoCdpDriver({
    transport,
    cloud,
    locators,
    doudianShopId: mergedInit.doudianShopId ?? "D1",
    primaryCarrier: mergedInit.primaryCarrier ?? "韵达快递",
    fallbackCarrier: mergedInit.fallbackCarrier ?? "中通快递",
    maxFreightFen: mergedInit.maxFreightFen ?? 600,
    getLiveConfig: () => {
      const c = engineRef?.getConfig();
      return c
        ? {
            doudianShopId: c.doudianShopId,
            primaryCarrier: c.primaryCarrier,
            fallbackCarrier: c.fallbackCarrier,
            maxFreightFen: c.maxFreightFen,
          }
        : {};
    },
    healerUrl: process.env.WXTZ_ARIA_HEALER_URL,
    healerApiKey: process.env.WXTZ_ARIA_HEALER_KEY,
    overridePath,
    initialLearnedProductIds: learnedProductIdBySku,
    onLearnedProductIds: (nextMap) => {
      learnedProductIdBySku = { ...nextMap };
      persistNow();
    },
    ...(opts.waybillRetryDelaysMs ? { waybillRetryDelaysMs: opts.waybillRetryDelaysMs } : {}),
  });

  const envOpenApi: DoudianOpenApiConfig | undefined =
    opts.openApiConfig ??
    (process.env.WXTZ_DOUDIAN_APP_KEY && process.env.WXTZ_DOUDIAN_APP_SECRET && process.env.WXTZ_DOUDIAN_ACCESS_TOKEN
      ? {
          appKey: process.env.WXTZ_DOUDIAN_APP_KEY,
          appSecret: process.env.WXTZ_DOUDIAN_APP_SECRET,
          accessToken: process.env.WXTZ_DOUDIAN_ACCESS_TOKEN,
          shopId: mergedInit.doudianShopId ?? "D1",
        }
      : undefined);

  const openApiDriver = envOpenApi
    ? new DoudianOpenApiDriver({ config: envOpenApi, cloud, dispatchFallback: egoDriver })
    : undefined;

  const initialDriver: ChannelDriverKind =
    mergedInit.channelDriver === "doudian_openapi" && openApiDriver
      ? "doudian_openapi"
      : "ego_cdp";

  const adapter = new SalesChannelAdapter({
    activeDriver: initialDriver,
    egoDriver,
    ...(openApiDriver ? { openApiDriver } : {}),
  });

  const wsHub = new MinimalWsHub();
  let taskQueueRef: WorkstationTaskQueue | undefined;
  const buildStatePayload = (snap?: ReturnType<WorkstationAutopilotEngine["getSnapshot"]>) => ({
    ...(snap ?? engine.getSnapshot()),
    ...(taskQueueRef ? { queue: taskQueueRef.getSnapshot() } : {}),
  });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver,
    cloud,
    initialConfig: {
      cloudEndpointUrl,
      cloudAdminToken,
      ...(deviceRefreshToken ? { deviceRefreshToken } : {}),
      templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
      leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
      ...mergedInit,
      channelDriver: initialDriver,
    },
    onConfigPersist: (cfg) => persistNow(cfg),
    onStateChange: (snap) => {
      wsHub.broadcastJson({ type: "workstation_state", data: buildStatePayload(snap) });
    },
  });
  engineRef = engine;

  const resolvedQueuePath =
    opts.queuePath !== undefined
      ? opts.queuePath
      : resolvedStatePath
        ? `${resolvedStatePath}.queue.json`
        : null;

  const taskQueue = new WorkstationTaskQueue({
    queuePath: resolvedQueuePath,
    onChange: () => {
      wsHub.broadcastJson({ type: "workstation_state", data: buildStatePayload() });
    },
    executor: async (task) => {
      const p = task.payload;
      if (task.kind === "sync_orders") return engine.runOrdersAndStockCruise({ pullOnly: p.pullOnly === true });
      if (task.kind === "sync_stock") {
        return engine.runSafeStockCruise({
          ...(typeof p.horizonDays === "number" ? { horizonDays: p.horizonDays } : {}),
          ...(p.shareWeights && typeof p.shareWeights === "object" ? { shareWeights: p.shareWeights as Record<string, number> } : {}),
        });
      }
      if (task.kind === "dispatch") {
        return engine.executeDispatchWave({
          ...(typeof p.singleWeaverId === "string" ? { singleWeaverId: p.singleWeaverId } : {}),
          ...(p.mode === "assist_fill" || p.mode === "confirm_once" || p.mode === "full_auto" ? { mode: p.mode } : {}),
          ...(typeof p.overrideMaxFreightFen === "number" ? { overrideMaxFreightFen: p.overrideMaxFreightFen } : {}),
        });
      }
      if (task.kind === "reconcile") return engine.reconcileParcelsAndBills();
      if (task.kind === "address_sync") return engine.prepareWeaverAddressSync(p as unknown as WeaverAddressSyncAction);
      return engine.createProductFromTemplate((p.spec ?? p) as unknown as DoudianListingDraftSpec);
    },
  });
  taskQueueRef = taskQueue;
  const bootQueueSnap = taskQueue.getSnapshot();
  if (bootQueueSnap.breakerState === "closed" && bootQueueSnap.counts.queued > 0) {
    void taskQueue.drain().catch(() => {});
  }

  const server = http.createServer((req, res) => {
    const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const originAllowed = isAllowedWorkstationOrigin(reqOrigin);
    if (reqOrigin && originAllowed) {
      res.setHeader("Access-Control-Allow-Origin", reqOrigin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (!originAllowed) {
      return sendJson(res, 403, { ok: false, message: "禁止不受信任来源访问本地抖店工作站" });
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (!isLoopbackHost(req.socket?.remoteAddress)) {
      return sendJson(res, 403, { ok: false, message: "本地工作站守护接口仅允许本机回环访问" });
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;

    void (async () => {
      if (req.method === "GET" && (p === "/health" || p === "/api/workstation/status")) {
        return sendJson(res, 200, {
          ok: true,
          service: "wxtz-workstation",
          wsClients: wsHub.clientCount,
          openApiConfigured: Boolean(openApiDriver),
          data: buildStatePayload(),
        });
      }

      if (req.method === "POST" && p === "/api/workstation/config") {
        const body = await readJsonBody(req);
        if (typeof body.cloudEndpointUrl === "string") cloudEndpointUrl = body.cloudEndpointUrl.trim();
        if (typeof body.cloudAdminToken === "string") cloudAdminToken = body.cloudAdminToken.trim();
        if (typeof body.deviceId === "string") deviceId = body.deviceId.trim();
        if (typeof body.deviceRefreshToken === "string") deviceRefreshToken = body.deviceRefreshToken.trim();
        const snap = engine.updateConfig(body as Partial<WorkstationConfig>);
        const tokenUpdatedNonEmpty = typeof body.cloudAdminToken === "string" && cloudAdminToken.length > 0;
        const driverOverridden = body.channelDriver !== undefined;
        if (tokenUpdatedNonEmpty && !driverOverridden) {
          void engine.syncCloudSettings().catch(() => {});
        }
        return sendJson(res, 200, { ok: true, data: snap });
      }

      if (req.method === "POST" && p === "/api/workstation/sync-settings") {
        await engine.syncCloudSettings();
        return sendJson(res, 200, { ok: true, data: engine.getSnapshot() });
      }

      if (req.method === "GET" && p === "/api/workstation/self-check") {
        return sendJson(res, 200, { ok: true, data: engine.getLastSelfCheck() ?? null });
      }

      if (req.method === "POST" && p === "/api/workstation/self-check") {
        const body = await readJsonBody(req);
        const mode = body.mode === "full" ? "full" : "light";
        const force = body.force === true;
        const healedNotes: string[] = [];
        const configPatch: Partial<WorkstationConfig> = {};
        if (typeof body.cloudEndpointUrl === "string" && body.cloudEndpointUrl.trim() && body.cloudEndpointUrl.trim() !== cloudEndpointUrl) {
          cloudEndpointUrl = body.cloudEndpointUrl.trim();
          configPatch.cloudEndpointUrl = cloudEndpointUrl;
          healedNotes.push("已自动更新云端网关地址");
        }
        if (typeof body.cloudAdminToken === "string" && body.cloudAdminToken.trim() && body.cloudAdminToken.trim() !== cloudAdminToken) {
          cloudAdminToken = body.cloudAdminToken.trim();
          configPatch.cloudAdminToken = cloudAdminToken;
          healedNotes.push("已自动刷新云端管理员凭证");
        }
        if (Object.keys(configPatch).length > 0) {
          engine.updateConfig(configPatch);
        }
        const report = await engine.runSelfCheck({
          mode,
          force,
          queueSnapshot: taskQueue.getSnapshot(),
          healedNotes,
        });
        return sendJson(res, 200, { ok: true, data: report });
      }

      if (req.method === "POST" && p === "/api/workstation/sync-readonly") {
        const data = await engine.runReadonlySixPageSweep();
        return sendJson(res, 200, { ok: true, data });
      }

      if (req.method === "POST" && p === "/api/workstation/sync-orders") {
        const body = await readJsonBody(req);
        const data = await engine.runOrdersAndStockCruise({ pullOnly: body.pullOnly === true });
        return sendJson(res, 200, { ok: true, data });
      }

      if (req.method === "POST" && p === "/api/workstation/sync-stock") {
        const body = await readJsonBody(req);
        const data = await engine.runSafeStockCruise({
          ...(typeof body.horizonDays === "number" ? { horizonDays: body.horizonDays } : {}),
          ...(body.shareWeights && typeof body.shareWeights === "object"
            ? { shareWeights: body.shareWeights as Record<string, number> }
            : {}),
        });
        return sendJson(res, 200, { ok: true, data });
      }

      if (req.method === "POST" && p === "/api/workstation/dispatch") {
        const body = await readJsonBody(req);
        const data = await engine.executeDispatchWave({
          ...(typeof body.singleWeaverId === "string" ? { singleWeaverId: body.singleWeaverId } : {}),
          ...(body.mode === "assist_fill" || body.mode === "confirm_once" || body.mode === "full_auto"
            ? { mode: body.mode }
            : {}),
          ...(typeof body.overrideMaxFreightFen === "number" ? { overrideMaxFreightFen: body.overrideMaxFreightFen } : {}),
        });
        return sendJson(res, 200, { ok: true, data });
      }

      if (req.method === "POST" && p === "/api/workstation/reconcile") {
        const data = await engine.reconcileParcelsAndBills();
        return sendJson(res, 200, { ok: true, data });
      }

      if (req.method === "POST" && p === "/api/workstation/create-product") {
        const body = await readJsonBody(req);
        const spec = (body.spec ?? body) as unknown as DoudianListingDraftSpec;
        const data = await engine.createProductFromTemplate(spec);
        return sendJson(res, 200, { ok: true, data });
      }

      if (req.method === "POST" && p === "/api/workstation/address-sync") {
        const body = await readJsonBody(req);
        const data = await engine.prepareWeaverAddressSync(body as unknown as WeaverAddressSyncAction);
        return sendJson(res, 200, { ok: true, data });
      }

      if (req.method === "POST" && p === "/api/workstation/resolve-exception") {
        const body = await readJsonBody(req);
        const data = engine.resolveException(String(body.id ?? ""));
        return sendJson(res, 200, { ok: true, data });
      }

      if (req.method === "GET" && p === "/api/workstation/queue") {
        return sendJson(res, 200, { ok: true, data: taskQueue.getSnapshot() });
      }

      if (req.method === "POST" && p === "/api/workstation/queue/enqueue") {
        const body = await readJsonBody(req);
        const kind = String(body.kind ?? "") as WorkstationTaskKind;
        const validKinds: readonly WorkstationTaskKind[] = ["sync_orders", "sync_stock", "dispatch", "reconcile", "address_sync", "create_product"];
        if (!validKinds.includes(kind)) {
          return sendJson(res, 400, { ok: false, message: `无效的任务类型：${kind}` });
        }
        const enq = taskQueue.enqueue({
          kind,
          payload: (body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
            ? (body.payload as Record<string, unknown>)
            : {}),
          ...(typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()
            ? { idempotencyKey: body.idempotencyKey.trim() }
            : {}),
        });
        const drainSummary = body.awaitDrain === true ? await taskQueue.drain() : undefined;
        if (body.awaitDrain !== true) void taskQueue.drain().catch(() => {});
        return sendJson(res, 200, {
          ok: true,
          data: { ...enq, ...(drainSummary ? { drainSummary } : {}), queue: taskQueue.getSnapshot() },
        });
      }

      if (req.method === "POST" && p === "/api/workstation/queue/resume") {
        const body = await readJsonBody(req);
        const resumed = taskQueue.resume(typeof body.taskId === "string" ? body.taskId : undefined);
        const drainSummary = body.awaitDrain === true ? await taskQueue.drain() : undefined;
        if (body.awaitDrain !== true) void taskQueue.drain().catch(() => {});
        return sendJson(res, 200, {
          ok: true,
          data: { ...resumed, ...(drainSummary ? { drainSummary } : {}), queue: taskQueue.getSnapshot() },
        });
      }

      if (req.method === "POST" && p === "/api/workstation/stop") {
        return sendJson(res, 200, { ok: true, data: engine.stop() });
      }

      if (req.method === "POST" && p === "/api/workstation/xlsx/product") {
        const body = await readJsonBody(req);
        const specs = (Array.isArray(body.specs) ? body.specs : [body.spec ?? body]) as DoudianListingDraftSpec[];
        const out = generateProductImportXlsx(specs);
        res.writeHead(200, {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${out.fileName}"`,
        });
        res.end(out.buffer);
        return;
      }

      if (req.method === "POST" && p === "/api/workstation/xlsx/stock") {
        const body = await readJsonBody(req);
        const targets = (Array.isArray(body.targets) ? body.targets : []) as StockSyncTarget[];
        const out = generateStockUpdateXlsx(targets);
        res.writeHead(200, {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${out.fileName}"`,
        });
        res.end(out.buffer);
        return;
      }

      sendJson(res, 404, { ok: false, message: `Unknown workstation route ${req.method} ${p}` });
    })().catch((err: unknown) => {
      sendJson(res, 500, { ok: false, message: err instanceof Error ? err.message : String(err) });
    });
  });

  server.on("upgrade", (req, socket) => {
    const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!isLoopbackHost(req.socket?.remoteAddress) || !isAllowedWorkstationOrigin(reqOrigin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wsHub.handleUpgrade(req, socket, JSON.stringify({ type: "workstation_state", data: buildStatePayload() }));
  });

  return {
    server,
    engine,
    wsHub,
    adapter,
    taskQueue,
    closeTransport: () => {
      taskQueue.dispose();
      return transport.close?.();
    },
  };
}

function isDirectEntry(): boolean {
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
  return entry === fileURLToPath(import.meta.url);
}

if (isDirectEntry()) {
  const port = Number(process.env.WXTZ_WORKSTATION_PORT ?? 3881);
  const host = process.env.WXTZ_WORKSTATION_HOST ?? "127.0.0.1";
  const { server, wsHub, closeTransport } = createWorkstationServer({ port, host });
  server.listen(port, host, () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    console.log(`[wxtz-workstation] READY http://${host}:${actualPort} (ws://${host}:${actualPort})`);
  });
  const shutdown = () => {
    wsHub.closeAll();
    void Promise.resolve(closeTransport?.()).finally(() => {
      server.close(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 2500).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

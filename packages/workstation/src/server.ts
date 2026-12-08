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
import { MinimalWsHub } from "./wsServer.ts";
import { generateProductImportXlsx, generateStockUpdateXlsx } from "./xlsxFallback.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const DEFAULT_OVERRIDE_PATH = path.join(REPO_ROOT, ".local-dev", "locators.override.json");

export interface WorkstationServerOptions {
  port?: number;
  host?: string;
  transport?: EgoBrowserTransport;
  cloudClient?: WorkstationCloudClient;
  openApiConfig?: DoudianOpenApiConfig;
  initialConfig?: Partial<WorkstationConfig>;
  overridePath?: string;
}

function createHttpCloudClient(getEndpoint: () => string, getToken: () => string): WorkstationCloudClient {
  return {
    async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      const endpoint = getEndpoint().trim();
      if (!endpoint) throw new Error("工作站尚未绑定云端后台地址");
      const token = getToken().trim();
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ action, adminToken: token, payload }),
        signal: AbortSignal.timeout(25_000),
      });
      const json = (await res.json()) as { ok?: boolean; data?: T; code?: string; message?: string };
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

export function createWorkstationServer(opts: WorkstationServerOptions = {}) {
  const overridePath = opts.overridePath ?? DEFAULT_OVERRIDE_PATH;
  let cloudEndpointUrl = opts.initialConfig?.cloudEndpointUrl ?? process.env.WXTZ_CLOUD_API_URL ?? "http://127.0.0.1:3880/wxtz-api";
  let cloudAdminToken = opts.initialConfig?.cloudAdminToken ?? process.env.WXTZ_ADMIN_TOKEN ?? "";

  const cloud = opts.cloudClient ?? createHttpCloudClient(() => cloudEndpointUrl, () => cloudAdminToken);
  const transport = opts.transport ?? createEgoCliTransport({ spaceName: "wxtz-doudian-workstation" });
  const locators = loadEffectiveLocators(overridePath);

  const egoDriver = new DoudianEgoCdpDriver({
    transport,
    cloud,
    locators,
    doudianShopId: opts.initialConfig?.doudianShopId ?? "D1",
    primaryCarrier: opts.initialConfig?.primaryCarrier ?? "韵达快递",
    fallbackCarrier: opts.initialConfig?.fallbackCarrier ?? "中通快递",
    maxFreightFen: opts.initialConfig?.maxFreightFen ?? 600,
    healerUrl: process.env.WXTZ_ARIA_HEALER_URL,
    healerApiKey: process.env.WXTZ_ARIA_HEALER_KEY,
    overridePath,
  });

  const envOpenApi: DoudianOpenApiConfig | undefined =
    opts.openApiConfig ??
    (process.env.WXTZ_DOUDIAN_APP_KEY && process.env.WXTZ_DOUDIAN_APP_SECRET && process.env.WXTZ_DOUDIAN_ACCESS_TOKEN
      ? {
          appKey: process.env.WXTZ_DOUDIAN_APP_KEY,
          appSecret: process.env.WXTZ_DOUDIAN_APP_SECRET,
          accessToken: process.env.WXTZ_DOUDIAN_ACCESS_TOKEN,
          shopId: opts.initialConfig?.doudianShopId ?? "D1",
        }
      : undefined);

  const openApiDriver = envOpenApi
    ? new DoudianOpenApiDriver({ config: envOpenApi, cloud, dispatchFallback: egoDriver })
    : undefined;

  const initialDriver: ChannelDriverKind =
    opts.initialConfig?.channelDriver === "doudian_openapi" && openApiDriver
      ? "doudian_openapi"
      : "ego_cdp";

  const adapter = new SalesChannelAdapter({
    activeDriver: initialDriver,
    egoDriver,
    ...(openApiDriver ? { openApiDriver } : {}),
  });

  const wsHub = new MinimalWsHub();
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver,
    cloud,
    initialConfig: {
      channelDriver: initialDriver,
      cloudEndpointUrl,
      cloudAdminToken,
      templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
      leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
      ...opts.initialConfig,
    },
    onStateChange: (snap) => {
      wsHub.broadcastJson({ type: "workstation_state", data: snap });
    },
  });

  const server = http.createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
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
          data: engine.getSnapshot(),
        });
      }

      if (req.method === "POST" && p === "/api/workstation/config") {
        const body = await readJsonBody(req);
        if (typeof body.cloudEndpointUrl === "string") cloudEndpointUrl = body.cloudEndpointUrl.trim();
        if (typeof body.cloudAdminToken === "string") cloudAdminToken = body.cloudAdminToken.trim();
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

      if (req.method === "POST" && p === "/api/workstation/sync-readonly") {
        const data = await engine.runReadonlySixPageSweep();
        return sendJson(res, 200, { ok: true, data });
      }

      if (req.method === "POST" && p === "/api/workstation/sync-orders") {
        const data = await engine.runOrdersAndStockCruise();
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
    if (!isLoopbackHost(req.socket?.remoteAddress)) {
      socket.destroy();
      return;
    }
    wsHub.handleUpgrade(req, socket, JSON.stringify({ type: "workstation_state", data: engine.getSnapshot() }));
  });

  return { server, engine, wsHub, adapter };
}

function isDirectEntry(): boolean {
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
  return entry === fileURLToPath(import.meta.url);
}

if (isDirectEntry()) {
  const port = Number(process.env.WXTZ_WORKSTATION_PORT ?? 3881);
  const host = process.env.WXTZ_WORKSTATION_HOST ?? "127.0.0.1";
  const { server, wsHub } = createWorkstationServer({ port, host });
  server.listen(port, host, () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    console.log(`[wxtz-workstation] READY http://${host}:${actualPort} (ws://${host}:${actualPort})`);
  });
  const shutdown = () => {
    wsHub.closeAll();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

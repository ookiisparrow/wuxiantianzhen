import { execFile } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  isTrustedWorkstationOrigin,
  validateDoudianListingDraft,
  type ChannelDriverKind,
  type DoudianDeltaProbeSnapshot,
  type DoudianExportReportKind,
  type DoudianListingDraftSpec,
  type StockSyncTarget,
  type WeaverAddressSyncAction,
} from "@wxtz/shared";
import { loadEffectiveLocators } from "./ariaHealer.ts";
import { WorkstationAutopilotEngine, type WorkstationConfig } from "./autopilotEngine.ts";
import { SalesChannelAdapter } from "./channelRouter.ts";
import { DoudianEgoCdpDriver, type WorkstationCloudClient } from "./drivers/egoCdpDriver.ts";
import { DoudianOpenApiDriver, type DoudianOpenApiConfig } from "./drivers/openApiDriver.ts";
import { RiskForensicsStore, isLoopbackHttpUrl, redactSensitiveText } from "./ego/riskForensics.ts";
import { createEgoCliTransport, type EgoBrowserTransport } from "./egoDriver.ts";
import { loadWorkstationState, saveWorkstationState, type PersistedRiskPauseState } from "./stateStore.ts";
import { WorkstationTaskQueue, type WorkstationTaskKind } from "./taskQueue.ts";
import { MinimalWsHub } from "./wsServer.ts";
import { generateProductImportXlsx, generateStockUpdateXlsx } from "./xlsxFallback.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const DEFAULT_OVERRIDE_PATH = path.join(REPO_ROOT, ".local-dev", "locators.override.json");
const DEFAULT_STATE_PATH = path.join(REPO_ROOT, ".local-dev", "workstation-state.json");
const DEFAULT_HOT_FOLDER_DIR = path.join(REPO_ROOT, ".local-dev", "csv-hotfolder");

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
  dispatchCheckpointPath?: string | null;
  incidentsDir?: string | null;
  doudianOrigin?: string;
  workstationToken?: string;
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

function parseCsvEnv(raw?: string): string[] {
  return String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** A-01: Strict Origin allowlist backed by `@wxtz/shared` `isTrustedWorkstationOrigin` (no wildcard CloudBase/extension origins). */
export function isAllowedWorkstationOrigin(originHeader?: string, configuredEndpointUrl?: string): boolean {
  if (!originHeader) return true; // non-browser local CLI / Node fetch sends no Origin header
  const origin = originHeader.trim();
  if (!origin || origin === "null") return false;
  return isTrustedWorkstationOrigin(origin, {
    extraAllowedOrigins: parseCsvEnv(process.env.WXTZ_WORKSTATION_ALLOWED_ORIGINS),
    allowedExtensionIds: parseCsvEnv(process.env.WXTZ_ALLOWED_EXTENSION_IDS),
    ...(configuredEndpointUrl ? { configuredEndpointUrl } : {}),
  });
}

/** A-01: Validates `cloudEndpointUrl` against loopback, trusted CloudBase origins, or explicit `WXTZ_ALLOWED_CLOUD_ENDPOINTS`. */
export function isAllowedCloudEndpointUrl(rawUrl: string): boolean {
  const clean = String(rawUrl ?? "").trim();
  if (!clean) return false;
  let u: URL;
  try {
    u = new URL(clean);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname.toLowerCase())) {
    return true;
  }
  const allowedEndpoints = parseCsvEnv(process.env.WXTZ_ALLOWED_CLOUD_ENDPOINTS);
  for (const allowed of allowedEndpoints) {
    if (clean === allowed || clean.startsWith(`${allowed.replace(/\/+$/, "")}/`)) return true;
    try {
      const au = new URL(allowed);
      if (au.origin.toLowerCase() === u.origin.toLowerCase()) return true;
    } catch {
      if (u.hostname.toLowerCase() === allowed.toLowerCase()) return true;
    }
  }
  return isTrustedWorkstationOrigin(u.origin, {
    extraAllowedOrigins: parseCsvEnv(process.env.WXTZ_WORKSTATION_ALLOWED_ORIGINS),
  });
}

function timingSafeTokenEquals(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseWeaverAddressSyncAction(
  raw: Record<string, unknown>,
): { ok: true; action: WeaverAddressSyncAction } | { ok: false; message: string } {
  const kind = raw.kind;
  if (kind === "prefill_new") {
    const weaverId = typeof raw.weaverId === "string" ? raw.weaverId.trim() : "";
    if (!weaverId) {
      return { ok: false, message: "prefill_new 地址同步缺少必填字段 weaverId" };
    }
    return {
      ok: true,
      action: {
        kind: "prefill_new",
        weaverId,
        ...(typeof raw.weaverNo === "string" && raw.weaverNo.trim() ? { weaverNo: raw.weaverNo.trim() } : {}),
        ...(typeof raw.alias === "string" && raw.alias.trim() ? { alias: raw.alias.trim() } : {}),
        ...(typeof raw.contactPhone === "string" ? { contactPhone: raw.contactPhone } : {}),
        ...(typeof raw.province === "string" ? { province: raw.province } : {}),
        ...(typeof raw.city === "string" ? { city: raw.city } : {}),
        ...(typeof raw.district === "string" ? { district: raw.district } : {}),
        ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
        ...(typeof raw.smartFillLine === "string" ? { smartFillLine: raw.smartFillLine } : {}),
      },
    };
  }
  if (kind === "verify_delete_3locks") {
    const weaverNo = typeof raw.weaverNo === "string" ? raw.weaverNo.trim() : "";
    if (!weaverNo) {
      return { ok: false, message: "verify_delete_3locks 地址核验缺少必填字段 weaverNo" };
    }
    const inFlightPackageCount =
      typeof raw.inFlightPackageCount === "number" && Number.isFinite(raw.inFlightPackageCount)
        ? raw.inFlightPackageCount
        : raw.inFlightPackageCount === null
          ? null
          : undefined;
    return {
      ok: true,
      action: {
        kind: "verify_delete_3locks",
        weaverNo,
        ...(typeof raw.weaverId === "string" && raw.weaverId.trim() ? { weaverId: raw.weaverId.trim() } : {}),
        ...(inFlightPackageCount !== undefined ? { inFlightPackageCount } : {}),
      },
    };
  }
  return {
    ok: false,
    message: `不支持的地址同步操作类型：${String(kind ?? "(空)")}（仅支持 prefill_new / verify_delete_3locks）`,
  };
}

function sendMacDesktopNotification(alert: { title: string; message: string }): void {
  if (process.platform !== "darwin") return;
  if (process.env.WXTZ_SIM_ONLY === "1" || process.env.WXTZ_DISABLE_DESKTOP_NOTIFY === "1") return;
  const clean = (s: string, max: number) =>
    String(s ?? "")
      .replace(/[\\"]/g, " ")
      .replace(/[\r\n]+/g, " ")
      .trim()
      .slice(0, max);
  const title = clean(alert.title, 60) || "无限天真助手提醒";
  const body = clean(alert.message, 160) || "请查看运营总控台";
  execFile(
    "osascript",
    ["-e", `display notification "${body}" with title "${title}" sound name "Glass"`],
    { timeout: 3000 },
    () => {},
  );
}

export function createWorkstationServer(opts: WorkstationServerOptions = {}) {
  const overridePath = opts.overridePath ?? (process.env.WXTZ_OVERRIDE_PATH?.trim() || DEFAULT_OVERRIDE_PATH);
  const resolvedStatePath = opts.statePath !== undefined ? opts.statePath : (opts.transport ? null : DEFAULT_STATE_PATH);
  const persisted = loadWorkstationState(resolvedStatePath);
  const mergedInit: Partial<WorkstationConfig> = {
    ...(persisted.config ?? {}),
    ...(opts.initialConfig ?? {}),
  };

  // A-01: Local workstation auth token (explicit opt > env > persisted > cryptographically random 24 bytes)
  const workstationToken =
    (opts.workstationToken ?? process.env.WXTZ_WORKSTATION_TOKEN ?? persisted.workstationToken ?? "").trim() ||
    crypto.randomBytes(24).toString("hex");

  let cloudEndpointUrl =
    mergedInit.cloudEndpointUrl ?? process.env.WXTZ_CLOUD_API_URL ?? "http://127.0.0.1:3880/wxtz-api";
  let cloudAdminToken = mergedInit.cloudAdminToken ?? process.env.WXTZ_ADMIN_TOKEN ?? "";
  let deviceId = (mergedInit.deviceId ?? process.env.WXTZ_DEVICE_ID ?? "").trim();
  let deviceRefreshToken = (mergedInit.deviceRefreshToken ?? process.env.WXTZ_DEVICE_REFRESH_TOKEN ?? "").trim();
  let learnedProductIdBySku: Record<string, string> = { ...(persisted.learnedProductIdBySku ?? {}) };
  let dailySchedule = { ...(persisted.dailySchedule ?? {}) };
  let syncCursors = { ...(persisted.syncCursors ?? {}) };
  let processedCsvHashes: Record<string, number> = { ...(persisted.processedCsvHashes ?? {}) };
  let lastDeltaProbe: DoudianDeltaProbeSnapshot | undefined = persisted.lastDeltaProbe;
  let exportCooldownUntil: Partial<Record<DoudianExportReportKind, number>> = { ...(persisted.exportCooldownUntil ?? {}) };
  let riskPaused: PersistedRiskPauseState | undefined = persisted.riskPaused ? { ...persisted.riskPaused } : undefined;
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
      workstationToken,
      ...(Object.keys(dailySchedule).length > 0 ? { dailySchedule } : {}),
      ...(Object.keys(syncCursors).length > 0 ? { syncCursors } : {}),
      ...(Object.keys(processedCsvHashes).length > 0 ? { processedCsvHashes } : {}),
      ...(lastDeltaProbe ? { lastDeltaProbe } : {}),
      ...(Object.keys(exportCooldownUntil).length > 0 ? { exportCooldownUntil } : {}),
      ...(riskPaused ? { riskPaused } : {}),
    });
  };
  if (resolvedStatePath && persisted.workstationToken !== workstationToken) {
    persistNow();
  }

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
  const resolvedIncidentsDir =
    opts.incidentsDir !== undefined
      ? opts.incidentsDir
      : resolvedStatePath
        ? path.join(path.dirname(resolvedStatePath), "risk-incidents")
        : null;
  const forensics = new RiskForensicsStore({ incidentsDir: resolvedIncidentsDir });
  const resolvedDoudianOrigin =
    opts.doudianOrigin ??
    (!opts.transport
      ? (process.env.WXTZ_DOUDIAN_ORIGIN?.trim() || "https://fxg.jinritemai.com")
      : (process.env.WXTZ_DOUDIAN_ORIGIN?.trim() || undefined));

  const transport =
    opts.transport ??
    createEgoCliTransport({
      spaceName: process.env.WXTZ_EGO_SPACE_NAME?.trim() || "wxtz-doudian-workstation",
      ...(resolvedDoudianOrigin ? { doudianOrigin: resolvedDoudianOrigin } : {}),
      forensics,
      incidentsDir: resolvedIncidentsDir,
      getCloudEndpointUrl: () => {
        const activeRun = engineRef?.getActiveRunCloudEndpointUrl();
        const current = engineRef?.getConfig().cloudEndpointUrl || cloudEndpointUrl;
        if (activeRun && isLoopbackHttpUrl(activeRun)) return activeRun;
        return current;
      },
    });
  const locators = loadEffectiveLocators(overridePath);

  const resolvedDispatchWalPath =
    opts.dispatchCheckpointPath !== undefined
      ? opts.dispatchCheckpointPath
      : resolvedStatePath
        ? `${resolvedStatePath}.dispatch-wal.json`
        : null;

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
            onlinePostDirectRpc: c.onlinePostDirectRpc,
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
    initialSyncCursors: syncCursors,
    onSyncCursors: (nextCursors) => {
      syncCursors = { ...nextCursors };
      persistNow();
    },
    dispatchCheckpointPath: resolvedDispatchWalPath,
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
    ? new DoudianOpenApiDriver({
        config: envOpenApi,
        cloud,
        dispatchFallback: egoDriver,
        getLiveShopId: () => engineRef?.getConfig().doudianShopId,
      })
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
    forensics,
    ...(resolvedDoudianOrigin ? { doudianOrigin: resolvedDoudianOrigin } : {}),
    usesBrowserForDispatch: true,
    initialDailySchedule: dailySchedule,
    initialDeltaProbe: lastDeltaProbe,
    initialProcessedCsvHashes: processedCsvHashes,
    initialExportCooldowns: exportCooldownUntil,
    initialRiskPaused: riskPaused,
    defaultHotFolderDir: DEFAULT_HOT_FOLDER_DIR,
    initialConfig: {
      cloudEndpointUrl,
      cloudAdminToken,
      ...(deviceId ? { deviceId } : {}),
      ...(deviceRefreshToken ? { deviceRefreshToken } : {}),
      templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
      leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
      csvHotFolderDir: DEFAULT_HOT_FOLDER_DIR,
      ...mergedInit,
      channelDriver: initialDriver,
    },
    onConfigPersist: (cfg) => persistNow(cfg),
    onDailySchedulePersist: (sched) => {
      dailySchedule = { ...sched };
      persistNow();
    },
    notifyDesktop: opts.transport ? undefined : sendMacDesktopNotification,
    onDeltaProbePersist: (snap) => {
      lastDeltaProbe = { ...snap };
      persistNow();
    },
    onProcessedCsvHashesPersist: (nextHashes) => {
      processedCsvHashes = { ...nextHashes };
      persistNow();
    },
    onExportCooldownsPersist: (nextCooldowns) => {
      exportCooldownUntil = { ...nextCooldowns };
      persistNow();
    },
    onRiskPausedPersist: (nextRiskPaused) => {
      riskPaused = nextRiskPaused ? { ...nextRiskPaused } : undefined;
      persistNow();
    },
    onIdle: () => {
      if (taskQueueRef && !engine.getSnapshot().riskPaused && !engine.isManuallyStopped()) {
        void taskQueueRef.drain().catch(() => {});
      }
    },
    onStop: () => {
      taskQueueRef?.pause("paused_manual");
    },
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
    dispatchCheckpointPath: resolvedDispatchWalPath,
    isBusy: () => engine.isRunning() || Boolean(engine.getSnapshot().riskPaused) || engine.isManuallyStopped(),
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
        const weaverIds = Array.isArray(p.weaverIds)
          ? p.weaverIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          : undefined;
        return engine.executeDispatchWave({
          ...(typeof p.singleWeaverId === "string" ? { singleWeaverId: p.singleWeaverId } : {}),
          ...(p.mode === "assist_fill" || p.mode === "confirm_once" || p.mode === "full_auto" ? { mode: p.mode } : {}),
          ...(typeof p.overrideMaxFreightFen === "number" ? { overrideMaxFreightFen: p.overrideMaxFreightFen } : {}),
          ...(p.urgentOnly === true ? { urgentOnly: true } : {}),
          ...(weaverIds && weaverIds.length > 0 ? { weaverIds } : {}),
          ...(p.reconcileBeforeDispatch === true ? { reconcileBeforeDispatch: true } : {}),
        });
      }
      if (task.kind === "reconcile") return engine.reconcileParcelsAndBills();
      if (task.kind === "address_sync") {
        const parsed = parseWeaverAddressSyncAction(p);
        if (!parsed.ok) throw new Error(parsed.message);
        return engine.prepareWeaverAddressSync(parsed.action);
      }
      return engine.createProductFromTemplate((p.spec ?? p) as unknown as DoudianListingDraftSpec);
    },
  });
  taskQueueRef = taskQueue;
  const bootQueueSnap = taskQueue.getSnapshot();
  if (bootQueueSnap.breakerState === "closed" && bootQueueSnap.counts.queued > 0 && !engine.getSnapshot().riskPaused) {
    void taskQueue.drain().catch(() => {});
  }

  const server = http.createServer((req, res) => {
    const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const originAllowed = isAllowedWorkstationOrigin(reqOrigin, cloudEndpointUrl);
    if (reqOrigin && originAllowed) {
      res.setHeader("Access-Control-Allow-Origin", reqOrigin);
      res.setHeader("Vary", "Origin");
      if (req.headers["access-control-request-private-network"] === "true") {
        res.setHeader("Access-Control-Allow-Private-Network", "true");
      }
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Workstation-Token");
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

    // A-01: `/health` remains accessible without token returning minimal non-sensitive probe payload
    if (req.method === "GET" && p === "/health") {
      return sendJson(res, 200, {
        ok: true,
        status: "ok",
        authRequired: true,
      });
    }

    // A-01: Enforce `X-Workstation-Token` on all `/api/*` endpoints
    if (p.startsWith("/api/")) {
      const providedToken = typeof req.headers["x-workstation-token"] === "string" ? req.headers["x-workstation-token"].trim() : "";
      if (!timingSafeTokenEquals(providedToken, workstationToken)) {
        return sendJson(res, 401, {
          ok: false,
          code: "UNAUTHORIZED",
          message: "缺少或无效的本地工作站访问令牌 X-Workstation-Token",
        });
      }
    }

    void (async () => {
      if (req.method === "GET" && p === "/api/workstation/status") {
        return sendJson(res, 200, {
          ok: true,
          service: "wxtz-workstation",
          wsClients: wsHub.clientCount,
          openApiConfigured: Boolean(openApiDriver),
          data: buildStatePayload(),
        });
      }

      if (req.method === "POST" && (p === "/api/workstation/config" || p === "/api/config")) {
        const body = await readJsonBody(req);
        if (
          body.channelDriver !== undefined &&
          body.channelDriver !== "ego_cdp" &&
          body.channelDriver !== "doudian_openapi"
        ) {
          return sendJson(res, 400, {
            ok: false,
            code: "VALIDATION_ERROR",
            message: `不支持的渠道驱动类型：${String(body.channelDriver)}`,
          });
        }
        if (
          body.syncMode !== undefined &&
          body.syncMode !== "auto" &&
          body.syncMode !== "page_json" &&
          body.syncMode !== "scheduled_csv"
        ) {
          return sendJson(res, 400, {
            ok: false,
            code: "VALIDATION_ERROR",
            message: `不支持的同步模式：${String(body.syncMode)}`,
          });
        }
        if (body.csvHotFolderDir !== undefined && typeof body.csvHotFolderDir !== "string") {
          return sendJson(res, 400, {
            ok: false,
            code: "VALIDATION_ERROR",
            message: "csvHotFolderDir 必须为字符串路径",
          });
        }
        for (const boolKey of [
          "onlinePostDirectRpc",
          "enableFrontierPush",
          "autoCancelUnpickedRefunds",
          "autoSkipBadAddress",
          "autoResumeAfterVerify",
          "autoReconcileDaily",
          "desktopNotifyEnabled",
        ] as const) {
          if (body[boolKey] !== undefined && typeof body[boolKey] !== "boolean") {
            return sendJson(res, 400, {
              ok: false,
              code: "VALIDATION_ERROR",
              message: `${boolKey} 必须为布尔值`,
            });
          }
        }
        const liveBefore = engine.getConfig();
        const prevEndpoint = liveBefore.cloudEndpointUrl.trim();
        const prevToken = liveBefore.cloudAdminToken.trim();
        if (typeof body.cloudEndpointUrl === "string") {
          const candidate = body.cloudEndpointUrl.trim();
          if (candidate && !isAllowedCloudEndpointUrl(candidate)) {
            return sendJson(res, 400, {
              ok: false,
              code: "VALIDATION_ERROR",
              message: `云端网关地址不在受信任白名单内：${candidate}`,
            });
          }
          cloudEndpointUrl = candidate;
          body.cloudEndpointUrl = candidate;
        }
        if (typeof body.cloudAdminToken === "string") {
          cloudAdminToken = body.cloudAdminToken.trim();
          body.cloudAdminToken = cloudAdminToken;
        }
        if (typeof body.deviceId === "string") {
          deviceId = body.deviceId.trim();
          body.deviceId = deviceId;
        }
        if (typeof body.deviceRefreshToken === "string") {
          deviceRefreshToken = body.deviceRefreshToken.trim();
          body.deviceRefreshToken = deviceRefreshToken;
        }
        const snap = engine.updateConfig(body as Partial<WorkstationConfig>);
        if (body.autopilotEnabled === true && taskQueue.getSnapshot().breakerState === "paused_manual") {
          taskQueue.resume();
        }
        const liveAfter = engine.getConfig();
        const cloudCredsChanged =
          liveAfter.cloudEndpointUrl.trim() !== prevEndpoint || liveAfter.cloudAdminToken.trim() !== prevToken;
        const hasCloudToken = liveAfter.cloudAdminToken.trim().length > 0;
        const driverOverridden = body.channelDriver !== undefined;
        let syncWarning: string | undefined;
        if (cloudCredsChanged && hasCloudToken && !driverOverridden) {
          try {
            await engine.syncCloudSettings();
          } catch (err) {
            syncWarning = err instanceof Error ? err.message : String(err);
          }
        }
        return sendJson(res, 200, { ok: true, data: snap, ...(syncWarning ? { syncWarning } : {}) });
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
        const liveCfg = engine.getConfig();
        const currentEndpoint = liveCfg.cloudEndpointUrl.trim();
        const currentToken = liveCfg.cloudAdminToken.trim();
        if (typeof body.cloudEndpointUrl === "string" && body.cloudEndpointUrl.trim() && body.cloudEndpointUrl.trim() !== currentEndpoint) {
          const candidate = body.cloudEndpointUrl.trim();
          if (!isAllowedCloudEndpointUrl(candidate)) {
            return sendJson(res, 400, {
              ok: false,
              code: "VALIDATION_ERROR",
              message: `云端网关地址不在受信任白名单内：${candidate}`,
            });
          }
          cloudEndpointUrl = candidate;
          configPatch.cloudEndpointUrl = cloudEndpointUrl;
          healedNotes.push("已自动更新云端网关地址");
        }
        if (typeof body.cloudAdminToken === "string" && body.cloudAdminToken.trim() && body.cloudAdminToken.trim() !== currentToken) {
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
        const weaverIds = Array.isArray(body.weaverIds)
          ? body.weaverIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          : undefined;
        const data = await engine.executeDispatchWave({
          ...(typeof body.singleWeaverId === "string" ? { singleWeaverId: body.singleWeaverId } : {}),
          ...(body.mode === "assist_fill" || body.mode === "confirm_once" || body.mode === "full_auto"
            ? { mode: body.mode }
            : {}),
          ...(typeof body.overrideMaxFreightFen === "number" ? { overrideMaxFreightFen: body.overrideMaxFreightFen } : {}),
          ...(body.urgentOnly === true ? { urgentOnly: true } : {}),
          ...(weaverIds && weaverIds.length > 0 ? { weaverIds } : {}),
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
        if (!spec || typeof spec !== "object" || !Array.isArray(spec.skus)) {
          return sendJson(res, 400, { ok: false, code: "VALIDATION_ERROR", message: "建品请求缺少合法的 spec 与 skus 数组" });
        }
        const check = validateDoudianListingDraft(spec);
        if (!check.valid) {
          return sendJson(res, 400, { ok: false, code: "VALIDATION_ERROR", message: check.errors.join("；") });
        }
        const data = await engine.createProductFromTemplate(spec);
        return sendJson(res, 200, { ok: true, data });
      }

      if (req.method === "POST" && p === "/api/workstation/address-sync") {
        const body = await readJsonBody(req);
        const parsed = parseWeaverAddressSyncAction(body);
        if (!parsed.ok) {
          return sendJson(res, 400, { ok: false, code: "VALIDATION_ERROR", message: parsed.message });
        }
        const data = await engine.prepareWeaverAddressSync(parsed.action);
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
        const taskPayload =
          body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
            ? (body.payload as Record<string, unknown>)
            : {};
        if (kind === "address_sync") {
          const parsed = parseWeaverAddressSyncAction(taskPayload);
          if (!parsed.ok) {
            return sendJson(res, 400, { ok: false, code: "VALIDATION_ERROR", message: parsed.message });
          }
        }
        const enq = taskQueue.enqueue({
          kind,
          payload: taskPayload,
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
        engine.clearManualStop();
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

      if (req.method === "GET" && p === "/api/workstation/risk-incidents") {
        const rawLimit = Number(url.searchParams.get("limit") ?? 20);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 20;
        return sendJson(res, 200, {
          ok: true,
          data: {
            incidents: forensics.listRecentIncidents(limit),
            incidentsDir: resolvedIncidentsDir || "",
          },
        });
      }

      if (req.method === "POST" && (p === "/api/workstation/risk-pause/resume" || p === "/api/risk-pause/resume")) {
        engine.clearRiskPause();
        return sendJson(res, 200, { ok: true, data: buildStatePayload() });
      }

      if (req.method === "POST" && (p === "/api/workstation/risk-pause/probe" || p === "/api/risk-pause/probe")) {
        const probe = await engine.probeRiskRecovery();
        return sendJson(res, 200, { ok: true, data: { ...probe, snapshot: buildStatePayload() } });
      }

      if (req.method === "POST" && (p === "/api/workstation/export/trigger" || p === "/api/export/trigger")) {
        const body = await readJsonBody(req);
        const rawKind = String(body.reportKind ?? "").trim();
        const validKinds: readonly DoudianExportReportKind[] = ["orders", "aftersales", "parcels", "shipping_bills"];
        if (!validKinds.includes(rawKind as DoudianExportReportKind)) {
          return sendJson(res, 400, {
            ok: false,
            code: "VALIDATION_ERROR",
            message: `不支持的导出报表类型：${rawKind || "(空)"}`,
          });
        }
        const lookbackDays = typeof body.lookbackDays === "number" && Number.isFinite(body.lookbackDays) ? body.lookbackDays : undefined;
        const data = await engine.triggerExportAndIngest(rawKind as DoudianExportReportKind, lookbackDays);
        return sendJson(res, 200, { ok: true, data });
      }

      if (req.method === "POST" && (p === "/api/workstation/csv-hotfolder/scan" || p === "/api/csv-hotfolder/scan")) {
        const data = await engine.scanCsvHotFolder();
        return sendJson(res, 200, { ok: true, data });
      }

      if (req.method === "GET" && (p === "/api/workstation/frontier/status" || p === "/api/frontier/status")) {
        const snap = engine.getSnapshot();
        return sendJson(res, 200, {
          ok: true,
          data: snap.frontierStatus ?? { installed: false, wsReadyState: null, recentEvents: [] },
        });
      }

      if (req.method === "POST" && (p === "/api/workstation/delta-probe" || p === "/api/delta-probe")) {
        const data = await engine.runDeltaProbe();
        return sendJson(res, 200, { ok: true, data });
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
      const rawMsg = err instanceof Error ? err.message : String(err);
      if (rawMsg.startsWith("RISK_PAUSED:")) {
        return sendJson(res, 409, { ok: false, code: "RISK_PAUSED", message: redactSensitiveText(rawMsg) });
      }
      sendJson(res, 500, { ok: false, message: redactSensitiveText(rawMsg) });
    });
  });

  server.on("upgrade", (req, socket) => {
    const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!isLoopbackHost(req.socket?.remoteAddress) || !isAllowedWorkstationOrigin(reqOrigin, cloudEndpointUrl)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const upgradeUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const wsToken =
      (typeof req.headers["x-workstation-token"] === "string" ? req.headers["x-workstation-token"].trim() : "") ||
      (upgradeUrl.searchParams.get("token") ?? "").trim();
    if (!timingSafeTokenEquals(wsToken, workstationToken)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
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
    forensics,
    workstationToken,
    closeTransport: () => {
      engine.dispose();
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
  const envStatePath = process.env.WXTZ_STATE_PATH?.trim();
  const envQueuePath = process.env.WXTZ_QUEUE_PATH?.trim();
  const envWalPath = process.env.WXTZ_DISPATCH_WAL_PATH?.trim();
  const envOverridePath = process.env.WXTZ_OVERRIDE_PATH?.trim();
  const envHotFolderDir = process.env.WXTZ_HOT_FOLDER_DIR?.trim();
  const { server, wsHub, closeTransport } = createWorkstationServer({
    port,
    host,
    ...(envStatePath ? { statePath: envStatePath } : {}),
    ...(envQueuePath ? { queuePath: envQueuePath } : {}),
    ...(envWalPath ? { dispatchCheckpointPath: envWalPath } : {}),
    ...(envOverridePath ? { overridePath: envOverridePath } : {}),
    ...(envHotFolderDir ? { initialConfig: { csvHotFolderDir: envHotFolderDir } } : {}),
  });
  server.listen(port, host, () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    console.log(`[wxtz-workstation] READY http://${host}:${actualPort} (ws://${host}:${actualPort})`);
  });
  const shutdown = () => {
    wsHub.closeAll();
    void Promise.resolve()
      .then(() => closeTransport?.())
      .catch(() => {})
      .finally(() => {
        server.close(() => process.exit(0));
      });
    setTimeout(() => process.exit(0), 2500).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

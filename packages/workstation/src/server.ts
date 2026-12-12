import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  isAllowedExternalEndpointUrl,
  isCloudAuthRejection,
  isTrustedWorkstationOrigin,
  validateDoudianListingDraft,
  type ChannelDriverKind,
  type DoudianDeltaProbeSnapshot,
  type DoudianExportReportKind,
  type DoudianListingDraftSpec,
  type StockSyncTarget,
  type WeaverAddressSyncAction,
} from "@wxtz/shared";
import type { WorkstationAlertNotifier } from "./alertNotifier.ts";
import { WorkstationAutopilotEngine, type CloudWorkstationSettings, type WorkstationConfig } from "./autopilotEngine.ts";
import { SalesChannelAdapter } from "./channelRouter.ts";
import { DoudianEgoCdpDriver, type WorkstationCloudClient } from "./drivers/egoCdpDriver.ts";
import { DoudianOpenApiDriver, type DoudianOpenApiConfig } from "./drivers/openApiDriver.ts";
import { RiskForensicsStore, isLoopbackHttpUrl, redactSensitiveText } from "./ego/riskForensics.ts";
import { createEgoCliTransport, type EgoBrowserTransport } from "./egoDriver.ts";
import { errMsg, isRecord } from "./fsUtils.ts";
import {
  PERSISTED_STRING_CONFIG_KEYS,
  loadWorkstationStateWithBackup,
  removeDispatchCheckpoint,
  saveWorkstationState,
  type PersistedRiskPauseState,
} from "./stateStore.ts";
import { WorkstationTaskQueue, type WorkstationTaskKind } from "./taskQueue.ts";
import type { WorkstationDispatchWaveOptions } from "./writers/dispatchWriter.ts";
import { MinimalWsHub } from "./wsServer.ts";
import { generateProductImportXlsx, generateStockUpdateXlsx } from "./xlsxFallback.ts";

export { isCloudAuthRejection };

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DEFAULT_OVERRIDE_PATH = path.join(REPO_ROOT, ".local-dev", "locators.override.json");
const DEFAULT_STATE_PATH = path.join(REPO_ROOT, ".local-dev", "workstation-state.json");
const DEFAULT_HOT_FOLDER_DIR = path.join(REPO_ROOT, ".local-dev", "csv-hotfolder");

const BOOL_CONFIG_KEYS = [
  "autopilotEnabled", "enableAutoStockCruise",
  "onlinePostDirectRpc", "enableFrontierPush", "autoCancelUnpickedRefunds",
  "autoSkipBadAddress", "autoResumeAfterVerify", "autoReconcileDaily", "desktopNotifyEnabled", "alertWebhookEnabled",
] as const;
const TIME_CST_CONFIG_KEYS = ["reconcileTimeCst", "morningDispatchTimeCst", "dispatchTimeCst"] as const;
const TIME_CST_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const POS_INT_CONFIG_KEYS = ["syncIntervalMin", "maxFreightFen"] as const;
const VALID_AUTOPILOT_MODES = new Set<string>(["assist_fill", "confirm_once", "full_auto"]);
const VALID_TASK_KINDS: readonly WorkstationTaskKind[] = ["sync_orders", "sync_stock", "dispatch", "reconcile", "address_sync", "create_product"];
const VALID_EXPORT_KINDS: readonly DoudianExportReportKind[] = ["orders", "aftersales", "parcels", "shipping_bills"];
const KNOWN_CONFIG_KEYS = new Set<string>([
  "channelDriver", "autopilotMode", "syncMode",
  ...BOOL_CONFIG_KEYS, ...TIME_CST_CONFIG_KEYS, ...POS_INT_CONFIG_KEYS, ...PERSISTED_STRING_CONFIG_KEYS,
]);

export interface WorkstationServerOptions {
  port?: number; host?: string; transport?: EgoBrowserTransport; cloudClient?: WorkstationCloudClient;
  alertNotifier?: WorkstationAlertNotifier;
  openApiConfig?: DoudianOpenApiConfig; initialConfig?: Partial<WorkstationConfig>; overridePath?: string;
  statePath?: string | null; queuePath?: string | null; dispatchCheckpointPath?: string | null;
  incidentsDir?: string | null; doudianOrigin?: string; workstationToken?: string; waybillRetryDelaysMs?: readonly number[];
  deferAutostart?: boolean;
}

const nonEmptyStr = (...candidates: Array<string | undefined>): string => {
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) return c.trim();
  }
  return "";
};

function createHttpCloudClient(opts: {
  getEndpoint: () => string;
  getToken: () => string;
  getDeviceId: () => string;
  getRefreshToken: () => string;
  onTokenRefreshed: (next: { token: string; refreshToken?: string; deviceId?: string }) => void;
}): WorkstationCloudClient & { waitForIdle(timeoutMs?: number): Promise<void> } {
  let inflightRefresh: { endpoint: string; promise: Promise<string | null> } | null = null;
  const inflightCalls = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflightCalls.add(p);
    return p.finally(() => { inflightCalls.delete(p); });
  };
  const callOnce = async <T>(endpoint: string, token: string, action: string, payload: Record<string, unknown>) => {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ action, adminToken: token, payload }),
      signal: AbortSignal.timeout(25_000),
    });
    const rawText = await res.text();
    let parsed: unknown;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      throw new Error(`Cloud HTTP ${res.status}: ${rawText.trim().slice(0, 200) || "non-JSON response"}`);
    }
    if (!isRecord(parsed)) {
      throw new Error(`Cloud HTTP ${res.status}: ${rawText.trim().slice(0, 200) || "invalid JSON payload"}`);
    }
    if (!res.ok && parsed.ok === undefined) {
      return { ok: false, code: `HTTP_${res.status}`, message: typeof parsed.message === "string" ? parsed.message : `Cloud HTTP ${res.status}` };
    }
    return parsed as { ok?: boolean; data?: T; code?: string; message?: string };
  };

  const refreshSingleFlight = async (endpoint: string, failedToken: string): Promise<string | null> => {
    if (opts.getEndpoint().trim() !== endpoint) return null;
    const currentToken = opts.getToken().trim();
    if (currentToken && currentToken !== failedToken) return currentToken;
    if (inflightRefresh && inflightRefresh.endpoint === endpoint) return inflightRefresh.promise;
    const promise = track((async () => {
      if (opts.getEndpoint().trim() !== endpoint) return null;
      const latestToken = opts.getToken().trim();
      if (latestToken && latestToken !== failedToken) return latestToken;
      const sentDeviceId = opts.getDeviceId().trim(), sentRefreshToken = opts.getRefreshToken().trim();
      if (!sentDeviceId || !sentRefreshToken) return null;
      const refreshed = await callOnce<{ token?: string; refreshToken?: string; deviceId?: string }>(
        endpoint, "", "admin.refreshSession", { deviceId: sentDeviceId, refreshToken: sentRefreshToken },
      ).catch(() => null);
      if (
        opts.getEndpoint().trim() !== endpoint ||
        opts.getDeviceId().trim() !== sentDeviceId ||
        opts.getRefreshToken().trim() !== sentRefreshToken
      ) {
        return null;
      }
      const nextToken = typeof refreshed?.data?.token === "string" ? refreshed.data.token.trim() : "";
      if (!refreshed?.ok || !nextToken) return null;
      const nextRefresh = typeof refreshed.data?.refreshToken === "string" ? refreshed.data.refreshToken.trim() : undefined;
      const nextDevId = typeof refreshed.data?.deviceId === "string" ? refreshed.data.deviceId.trim() : sentDeviceId;
      opts.onTokenRefreshed({ token: nextToken, ...(nextRefresh ? { refreshToken: nextRefresh } : {}), deviceId: nextDevId });
      return nextToken;
    })()).finally(() => { if (inflightRefresh?.promise === promise) inflightRefresh = null; });
    inflightRefresh = { endpoint, promise };
    return promise;
  };

  return {
    async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      return track((async () => {
        const endpoint = opts.getEndpoint().trim();
        if (!endpoint) throw new Error("工作站尚未绑定云端后台地址");
        const sentToken = opts.getToken().trim();
        let json = await callOnce<T>(endpoint, sentToken, action, payload);
        if (!json.ok && action !== "admin.refreshSession" && isCloudAuthRejection(json.code, json.message ?? "")) {
          const nextToken = await refreshSingleFlight(endpoint, sentToken);
          if (nextToken) json = await callOnce<T>(endpoint, nextToken, action, payload);
        }
        if (!json.ok) {
          const err = new Error(`[${json.code ?? "CLOUD_ERR"}] ${json.message ?? "云端后台调用失败"}`) as Error & { authScope?: "cloud" };
          if (isCloudAuthRejection(json.code, json.message ?? "")) err.authScope = "cloud";
          throw err;
        }
        return json.data as T;
      })());
    },
    async waitForIdle(timeoutMs = 5_000): Promise<void> {
      if (inflightCalls.size === 0) return;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...inflightCalls]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(50, timeoutMs));
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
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
  if (!isRecord(parsed)) throw new Error("请求体必须为 JSON 对象");
  return parsed;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function sendXlsx(res: http.ServerResponse, out: { fileName: string; buffer: Buffer }): void {
  res.writeHead(200, {
    "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "Content-Disposition": `attachment; filename="${out.fileName}"`,
  });
  res.end(out.buffer);
}

const isLoopbackHost = (addr?: string) => !addr || addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
const parseCsvEnv = (raw?: string) => String(raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function isAllowedWorkstationOrigin(originHeader?: string, configuredEndpointUrl?: string): boolean {
  if (!originHeader) return true;
  const origin = originHeader.trim();
  if (!origin || origin === "null") return false;
  return isTrustedWorkstationOrigin(origin, {
    extraAllowedOrigins: parseCsvEnv(process.env.WXTZ_WORKSTATION_ALLOWED_ORIGINS),
    allowedExtensionIds: parseCsvEnv(process.env.WXTZ_ALLOWED_EXTENSION_IDS),
    ...(configuredEndpointUrl ? { configuredEndpointUrl } : {}),
  });
}

export function isAllowedCloudEndpointUrl(rawUrl: string): boolean {
  const clean = String(rawUrl ?? "").trim();
  if (!clean) return false;
  let u: URL;
  try { u = new URL(clean); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname.toLowerCase())) return true;
  for (const allowed of parseCsvEnv(process.env.WXTZ_ALLOWED_CLOUD_ENDPOINTS)) {
    if (clean === allowed || clean.startsWith(`${allowed.replace(/\/+$/, "")}/`)) return true;
    try { if (new URL(allowed).origin.toLowerCase() === u.origin.toLowerCase()) return true; } catch {
      if (u.hostname.toLowerCase() === allowed.toLowerCase()) return true;
    }
  }
  return isTrustedWorkstationOrigin(u.origin, { extraAllowedOrigins: parseCsvEnv(process.env.WXTZ_WORKSTATION_ALLOWED_ORIGINS) });
}

function timingSafeTokenEquals(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, "utf8"), b = Buffer.from(expected, "utf8");
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseDispatchOptions(p: Record<string, unknown>, includeReconcile = false): WorkstationDispatchWaveOptions {
  const weaverIds = Array.isArray(p.weaverIds) ? p.weaverIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : undefined;
  return {
    ...(typeof p.singleWeaverId === "string" ? { singleWeaverId: p.singleWeaverId } : {}),
    ...(p.mode === "assist_fill" || p.mode === "confirm_once" || p.mode === "full_auto" ? { mode: p.mode } : {}),
    ...(typeof p.overrideMaxFreightFen === "number" ? { overrideMaxFreightFen: p.overrideMaxFreightFen } : {}),
    ...(p.urgentOnly === true ? { urgentOnly: true } : {}),
    ...(weaverIds?.length ? { weaverIds } : {}),
    ...(p.humanConfirmed === true ? { humanConfirmed: true } : {}),
    ...(includeReconcile && p.reconcileBeforeDispatch === true ? { reconcileBeforeDispatch: true } : {}),
  };
}

function parseWeaverAddressSyncAction(
  raw: Record<string, unknown>,
): { ok: true; action: WeaverAddressSyncAction } | { ok: false; message: string } {
  const kind = raw.kind;
  const trimStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (kind === "prefill_new") {
    const weaverId = trimStr(raw.weaverId);
    if (!weaverId) return { ok: false, message: "prefill_new 地址同步缺少必填字段 weaverId" };
    const action: Record<string, unknown> = { kind: "prefill_new", weaverId };
    for (const k of ["weaverNo", "alias"] as const) if (trimStr(raw[k])) action[k] = trimStr(raw[k]);
    for (const k of ["contactPhone", "province", "city", "district", "detail", "smartFillLine"] as const) {
      if (typeof raw[k] === "string") action[k] = raw[k];
    }
    if (raw.allowDirtyAddressReplace === true) action.allowDirtyAddressReplace = true;
    return { ok: true, action: action as unknown as WeaverAddressSyncAction };
  }
  if (kind === "verify_delete_3locks") {
    const weaverNo = trimStr(raw.weaverNo);
    if (!weaverNo) return { ok: false, message: "verify_delete_3locks 地址核验缺少必填字段 weaverNo" };
    const inFlight = typeof raw.inFlightPackageCount === "number" && Number.isFinite(raw.inFlightPackageCount)
      ? raw.inFlightPackageCount : raw.inFlightPackageCount === null ? null : undefined;
    return {
      ok: true,
      action: {
        kind: "verify_delete_3locks", weaverNo,
        ...(trimStr(raw.weaverId) ? { weaverId: trimStr(raw.weaverId) } : {}),
        ...(inFlight !== undefined ? { inFlightPackageCount: inFlight } : {}),
        ...(raw.allowDirtyAddressReplace === true ? { allowDirtyAddressReplace: true } : {}),
      },
    };
  }
  return { ok: false, message: `不支持的地址同步操作类型：${String(kind ?? "(空)")}（仅支持 prefill_new / verify_delete_3locks）` };
}

function sendMacDesktopNotification(alert: { title: string; message: string }): void {
  if (process.platform !== "darwin" || process.env.WXTZ_SIM_ONLY === "1" || process.env.WXTZ_DISABLE_DESKTOP_NOTIFY === "1") return;
  const clean = (s: string, max: number) => String(s ?? "").replace(/[\\"]/g, " ").replace(/[\r\n]+/g, " ").trim().slice(0, max);
  execFile(
    "osascript",
    ["-e", `display notification "${clean(alert.message, 160) || "请查看运营总控台"}" with title "${clean(alert.title, 60) || "无限天真助手提醒"}" sound name "Glass"`],
    { timeout: 3000 },
    () => {},
  );
}

export function resolveWorkstationStatePath(
  opts: Pick<WorkstationServerOptions, "statePath" | "transport"> = {},
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (opts.statePath !== undefined) return opts.statePath;
  if (opts.transport) return null;
  return env.WXTZ_STATE_PATH?.trim() || DEFAULT_STATE_PATH;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

export function acquireWorkstationInstanceLock(
  statePath: string,
  pid = process.pid,
  nowFn: () => number = Date.now,
): { acquired: true; lockPath: string; release: () => void } | { acquired: false; lockPath: string; holderPid: number } {
  const lockPath = `${statePath}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const tempPath = `${lockPath}.tmp.${pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.writeFileSync(tempPath, `${pid}\n`, { encoding: "utf8", mode: 0o600 });
    const myStat = fs.statSync(tempPath);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.linkSync(tempPath, lockPath);
        const release = () => {
          try {
            const curStat = fs.lstatSync(lockPath);
            if (curStat.dev === myStat.dev && curStat.ino === myStat.ino) {
              const cur = fs.readFileSync(lockPath, "utf8").trim();
              if (cur === String(pid)) fs.unlinkSync(lockPath);
            }
          } catch {}
        };
        return { acquired: true, lockPath, release };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "EEXIST") throw err;
        let rawPid = "";
        let staleStat: fs.Stats | null = null;
        try {
          const st = fs.lstatSync(lockPath);
          staleStat = st;
          if (st.isSymbolicLink()) {
            try {
              const check = fs.lstatSync(lockPath);
              if (check.dev === st.dev && check.ino === st.ino) fs.unlinkSync(lockPath);
            } catch {}
            continue;
          }
          if (st.isFile()) {
            rawPid = fs.readFileSync(lockPath, "utf8").trim();
          }
        } catch {
          continue;
        }
        const existingPid = /^\d+$/.test(rawPid) ? Number(rawPid) : NaN;
        if (Number.isInteger(existingPid) && existingPid > 0 && isPidAlive(existingPid)) {
          return { acquired: false, lockPath, holderPid: existingPid };
        }
        if (!rawPid && staleStat && staleStat.mtimeMs > 0 && nowFn() - staleStat.mtimeMs < 2_000) {
          return { acquired: false, lockPath, holderPid: 0 };
        }
        try {
          if (staleStat) {
            const cur = fs.lstatSync(lockPath);
            if (cur.dev === staleStat.dev && cur.ino === staleStat.ino) fs.unlinkSync(lockPath);
          }
        } catch {}
      }
    }
    return { acquired: false, lockPath, holderPid: 0 };
  } finally {
    try { fs.unlinkSync(tempPath); } catch {}
  }
}

export function createWorkstationServer(opts: WorkstationServerOptions = {}) {
  const overridePath = opts.overridePath ?? (process.env.WXTZ_OVERRIDE_PATH?.trim() || DEFAULT_OVERRIDE_PATH);
  const resolvedStatePath = resolveWorkstationStatePath(opts);
  const { state: persisted, corruptBackupPath } = loadWorkstationStateWithBackup(resolvedStatePath);
  const mergedInit: Partial<WorkstationConfig> = {
    ...(persisted.config ?? {}),
    ...(opts.initialConfig ?? {}),
    ...(corruptBackupPath ? { autopilotEnabled: false } : {}),
  };

  const workstationToken =
    nonEmptyStr(opts.workstationToken, process.env.WXTZ_WORKSTATION_TOKEN, persisted.workstationToken) ||
    crypto.randomBytes(24).toString("hex");

  const hasExplicitEndpoint = typeof opts.initialConfig?.cloudEndpointUrl === "string";
  const hasExplicitToken = typeof opts.initialConfig?.cloudAdminToken === "string";
  const hasExplicitDeviceId = typeof opts.initialConfig?.deviceId === "string";
  const hasExplicitRefresh = typeof opts.initialConfig?.deviceRefreshToken === "string";
  const hasExplicitWebhook = typeof opts.initialConfig?.alertWebhookUrl === "string";
  let cloudEndpointUrl = hasExplicitEndpoint
    ? opts.initialConfig!.cloudEndpointUrl!.trim()
    : nonEmptyStr(mergedInit.cloudEndpointUrl, process.env.WXTZ_CLOUD_API_URL, "http://127.0.0.1:3880/wxtz-api");
  let cloudAdminToken = hasExplicitToken
    ? opts.initialConfig!.cloudAdminToken!.trim()
    : nonEmptyStr(mergedInit.cloudAdminToken, process.env.WXTZ_ADMIN_TOKEN);
  let deviceId = hasExplicitDeviceId
    ? opts.initialConfig!.deviceId!.trim()
    : nonEmptyStr(mergedInit.deviceId, process.env.WXTZ_DEVICE_ID);
  let deviceRefreshToken = hasExplicitRefresh
    ? opts.initialConfig!.deviceRefreshToken!.trim()
    : nonEmptyStr(mergedInit.deviceRefreshToken, process.env.WXTZ_DEVICE_REFRESH_TOKEN);
  const initialAlertWebhookUrl = hasExplicitWebhook
    ? opts.initialConfig!.alertWebhookUrl!.trim()
    : nonEmptyStr(mergedInit.alertWebhookUrl, process.env.WXTZ_ALERT_WEBHOOK_URL);
  const state = {
    cloudSettings: persisted.cloudSettings ? { ...persisted.cloudSettings } : (undefined as CloudWorkstationSettings | undefined),
    learnedProductIdBySku: { ...(persisted.learnedProductIdBySku ?? {}) } as Record<string, string>,
    dailySchedule: { ...(persisted.dailySchedule ?? {}) },
    syncCursors: { ...(persisted.syncCursors ?? {}) },
    processedCsvHashes: { ...(persisted.processedCsvHashes ?? {}) } as Record<string, number>,
    lastDeltaProbe: persisted.lastDeltaProbe as DoudianDeltaProbeSnapshot | undefined,
    exportCooldownUntil: { ...(persisted.exportCooldownUntil ?? {}) } as Partial<Record<DoudianExportReportKind, number>>,
    pendingExportTasks: { ...(persisted.pendingExportTasks ?? {}) } as Partial<Record<DoudianExportReportKind, string>>,
    pendingExportTaskMeta: { ...(persisted.pendingExportTaskMeta ?? {}) } as Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>,
    riskPaused: persisted.riskPaused ? { ...persisted.riskPaused } : (undefined as PersistedRiskPauseState | undefined),
    lastAutoStockCruiseAt: persisted.lastAutoStockCruiseAt,
    lastSyncedTargetStockBySku: persisted.lastSyncedTargetStockBySku ? { ...persisted.lastSyncedTargetStockBySku } : undefined,
  };
  let engineRef: WorkstationAutopilotEngine | undefined;

  const persistNow = (cfgOverride?: WorkstationConfig) => {
    saveWorkstationState(resolvedStatePath, {
      config: cfgOverride ?? engineRef?.getConfig() ?? { ...mergedInit, cloudEndpointUrl, cloudAdminToken, deviceId, deviceRefreshToken, alertWebhookUrl: initialAlertWebhookUrl },
      ...(state.cloudSettings ? { cloudSettings: state.cloudSettings } : {}),
      learnedProductIdBySku: state.learnedProductIdBySku,
      workstationToken,
      ...(Object.keys(state.dailySchedule).length ? { dailySchedule: state.dailySchedule } : {}),
      ...(Object.keys(state.syncCursors).length ? { syncCursors: state.syncCursors } : {}),
      ...(Object.keys(state.processedCsvHashes).length ? { processedCsvHashes: state.processedCsvHashes } : {}),
      ...(state.lastDeltaProbe ? { lastDeltaProbe: state.lastDeltaProbe } : {}),
      ...(Object.keys(state.exportCooldownUntil).length ? { exportCooldownUntil: state.exportCooldownUntil } : {}),
      ...(Object.keys(state.pendingExportTasks).length ? { pendingExportTasks: state.pendingExportTasks } : {}),
      ...(Object.keys(state.pendingExportTaskMeta).length ? { pendingExportTaskMeta: state.pendingExportTaskMeta } : {}),
      ...(state.riskPaused ? { riskPaused: state.riskPaused } : {}),
      ...(typeof state.lastAutoStockCruiseAt === "number" && state.lastAutoStockCruiseAt > 0 ? { lastAutoStockCruiseAt: state.lastAutoStockCruiseAt } : {}),
      ...(state.lastSyncedTargetStockBySku && Object.keys(state.lastSyncedTargetStockBySku).length ? { lastSyncedTargetStockBySku: state.lastSyncedTargetStockBySku } : {}),
    });
  };
  const patchState = <K extends keyof typeof state>(key: K, val: (typeof state)[K]) => { state[key] = val; persistNow(); };
  if (resolvedStatePath && persisted.workstationToken !== workstationToken) persistNow();

  const httpCloudClient = opts.cloudClient ? undefined : createHttpCloudClient({
    getEndpoint: () => cloudEndpointUrl,
    getToken: () => cloudAdminToken,
    getDeviceId: () => deviceId,
    getRefreshToken: () => deviceRefreshToken,
    onTokenRefreshed: (next) => {
      cloudAdminToken = next.token;
      if (next.refreshToken) deviceRefreshToken = next.refreshToken;
      if (next.deviceId) deviceId = next.deviceId;
      if (engineRef) {
        engineRef.applyRefreshedCloudToken({
          cloudAdminToken: next.token,
          ...(next.refreshToken ? { deviceRefreshToken: next.refreshToken } : {}),
          ...(next.deviceId ? { deviceId: next.deviceId } : {}),
        });
      } else persistNow();
    },
  });
  const cloud: WorkstationCloudClient = opts.cloudClient ?? httpCloudClient!;

  const resolvedIncidentsDir =
    opts.incidentsDir !== undefined ? opts.incidentsDir : resolvedStatePath ? path.join(path.dirname(resolvedStatePath), "risk-incidents") : null;
  const forensics = new RiskForensicsStore({ incidentsDir: resolvedIncidentsDir });
  const resolvedDoudianOrigin =
    opts.doudianOrigin ?? (!opts.transport ? (process.env.WXTZ_DOUDIAN_ORIGIN?.trim() || "https://fxg.jinritemai.com") : (process.env.WXTZ_DOUDIAN_ORIGIN?.trim() || undefined));

  const transport = opts.transport ?? createEgoCliTransport({
    spaceName: process.env.WXTZ_EGO_SPACE_NAME?.trim() || "wxtz-doudian-workstation",
    ...(resolvedDoudianOrigin ? { doudianOrigin: resolvedDoudianOrigin } : {}),
    forensics,
    incidentsDir: resolvedIncidentsDir,
    getCloudEndpointUrl: () => {
      const activeRun = engineRef?.getActiveRunCloudEndpointUrl();
      return activeRun && isLoopbackHttpUrl(activeRun) ? activeRun : (engineRef?.getConfig().cloudEndpointUrl || cloudEndpointUrl);
    },
    getSourceCloudEndpointUrl: () => engineRef?.getActiveRunCloudEndpointUrl(),
    getCloudEnvStage: () => engineRef?.getCloudEnvStage(),
    getSourceEnvStage: () => engineRef?.getActiveRunEnvStage(),
    getPendingCancelWeaverNo: () => engineRef?.getActiveCancelPickupWeaverNo(),
    shouldAbort: () => engineRef?.isAborting() ?? false,
  });

  const resolvedDispatchWalPath =
    opts.dispatchCheckpointPath !== undefined ? opts.dispatchCheckpointPath : resolvedStatePath ? `${resolvedStatePath}.dispatch-wal.json` : null;

  const egoDriver = new DoudianEgoCdpDriver({
    transport, cloud,
    doudianShopId: mergedInit.doudianShopId ?? "D1",
    primaryCarrier: mergedInit.primaryCarrier ?? "韵达快递",
    fallbackCarrier: mergedInit.fallbackCarrier ?? "中通快递",
    maxFreightFen: mergedInit.maxFreightFen ?? 600,
    getLiveConfig: () => {
      const c = engineRef?.getConfig();
      return c ? { doudianShopId: c.doudianShopId, primaryCarrier: c.primaryCarrier, fallbackCarrier: c.fallbackCarrier, maxFreightFen: c.maxFreightFen, onlinePostDirectRpc: c.onlinePostDirectRpc } : {};
    },
    healerUrl: process.env.WXTZ_ARIA_HEALER_URL,
    healerApiKey: process.env.WXTZ_ARIA_HEALER_KEY,
    overridePath,
    initialLearnedProductIds: state.learnedProductIdBySku,
    onLearnedProductIds: (m) => patchState("learnedProductIdBySku", { ...m }),
    initialSyncCursors: state.syncCursors,
    onSyncCursors: (c) => patchState("syncCursors", { ...c }),
    dispatchCheckpointPath: resolvedDispatchWalPath,
    ...(opts.waybillRetryDelaysMs ? { waybillRetryDelaysMs: opts.waybillRetryDelaysMs } : {}),
  });

  const envOpenApi: DoudianOpenApiConfig | undefined =
    opts.openApiConfig ??
    (process.env.WXTZ_DOUDIAN_APP_KEY && process.env.WXTZ_DOUDIAN_APP_SECRET && process.env.WXTZ_DOUDIAN_ACCESS_TOKEN
      ? { appKey: process.env.WXTZ_DOUDIAN_APP_KEY, appSecret: process.env.WXTZ_DOUDIAN_APP_SECRET, accessToken: process.env.WXTZ_DOUDIAN_ACCESS_TOKEN, shopId: mergedInit.doudianShopId ?? "D1" }
      : undefined);

  const openApiDriver = envOpenApi
    ? new DoudianOpenApiDriver({ config: envOpenApi, cloud, dispatchFallback: egoDriver, getLiveShopId: () => engineRef?.getConfig().doudianShopId })
    : undefined;
  const initialDriver: ChannelDriverKind = mergedInit.channelDriver === "doudian_openapi" && openApiDriver ? "doudian_openapi" : "ego_cdp";
  const adapter = new SalesChannelAdapter({ activeDriver: initialDriver, egoDriver, ...(openApiDriver ? { openApiDriver } : {}) });

  const wsHub = new MinimalWsHub();
  let taskQueueRef: WorkstationTaskQueue | undefined;
  const buildStatePayload = (snap?: ReturnType<WorkstationAutopilotEngine["getSnapshot"]>) => ({
    ...(snap ?? engine.getSnapshot()),
    ...(taskQueueRef ? { queue: taskQueueRef.getSnapshot() } : {}),
  });

  const engine = new WorkstationAutopilotEngine({
    adapter, egoDriver, cloud, forensics,
    ...(opts.alertNotifier ? { alertNotifier: opts.alertNotifier } : {}),
    ...(resolvedDoudianOrigin ? { doudianOrigin: resolvedDoudianOrigin } : {}),
    usesBrowserForDispatch: true,
    initialDailySchedule: state.dailySchedule,
    initialCloudSettings: state.cloudSettings,
    initialDeltaProbe: state.lastDeltaProbe,
    initialProcessedCsvHashes: state.processedCsvHashes,
    initialExportCooldowns: state.exportCooldownUntil,
    initialPendingExportTasks: state.pendingExportTasks,
    initialPendingExportTaskMeta: state.pendingExportTaskMeta,
    initialRiskPaused: state.riskPaused,
    ...(typeof state.lastAutoStockCruiseAt === "number" ? { initialLastAutoStockCruiseAt: state.lastAutoStockCruiseAt } : {}),
    ...(state.lastSyncedTargetStockBySku ? { initialLastSyncedTargetStockBySku: state.lastSyncedTargetStockBySku } : {}),
    ...(opts.deferAutostart ? { deferAutostart: true } : {}),
    defaultHotFolderDir: DEFAULT_HOT_FOLDER_DIR,
    initialConfig: {
      templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
      leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
      csvHotFolderDir: DEFAULT_HOT_FOLDER_DIR,
      ...mergedInit,
      cloudEndpointUrl,
      cloudAdminToken,
      ...(deviceId ? { deviceId } : {}),
      ...(deviceRefreshToken ? { deviceRefreshToken } : {}),
      alertWebhookUrl: initialAlertWebhookUrl,
      channelDriver: initialDriver,
    },
    onConfigPersist: (cfg) => persistNow(cfg),
    onCloudSettingsPersist: (cs) => patchState("cloudSettings", cs ? { ...cs } : undefined),
    onDailySchedulePersist: (s) => patchState("dailySchedule", { ...s }),
    notifyDesktop: opts.transport ? undefined : sendMacDesktopNotification,
    onDeltaProbePersist: (s) => patchState("lastDeltaProbe", { ...s }),
    onProcessedCsvHashesPersist: (h) => patchState("processedCsvHashes", { ...h }),
    onExportCooldownsPersist: (c) => patchState("exportCooldownUntil", { ...c }),
    onPendingExportTasksPersist: (t) => patchState("pendingExportTasks", { ...t }),
    onPendingExportTaskMetaPersist: (m) => patchState("pendingExportTaskMeta", { ...m }),
    onStockCruiseStatePersist: (s) => {
      state.lastAutoStockCruiseAt = s.lastAutoStockCruiseAt;
      state.lastSyncedTargetStockBySku = { ...s.lastSyncedTargetStockBySku };
      persistNow();
    },
    onRiskPausedPersist: (rp) => {
      patchState("riskPaused", rp ? { ...rp } : undefined);
      if (rp && taskQueueRef) {
        const qSnap = taskQueueRef.getSnapshot();
        if (qSnap.counts.queued + qSnap.counts.retrying > 0) {
          taskQueueRef.pause(rp.kind === "auth_expired" ? "paused_auth" : "paused_captcha");
        }
      }
    },
    onIdle: () => {
      if (!taskQueueRef || engine.getSnapshot().riskPaused || engine.isManuallyStopped()) return;
      const breaker = taskQueueRef.getSnapshot().breakerState;
      if (breaker === "paused_auth" || breaker === "paused_captcha") taskQueueRef.resume(undefined, { includeDeadLetter: false });
      void taskQueueRef.drain().catch(() => {});
    },
    onStop: () => { taskQueueRef?.pause("paused_manual"); },
    onStateChange: (snap) => { wsHub.broadcastJson({ type: "workstation_state", data: buildStatePayload(snap) }); },
  });
  engineRef = engine;
  openApiDriver?.setShouldAbort(() => engine.isAborting());
  if (corruptBackupPath) {
    engine.recordStartupWarning(
      "工作站状态文件损坏，已备份并重置",
      `原状态文件解析失败，已备份至 ${corruptBackupPath}；本次以安全默认（自动驾驶关闭）启动，请核查后重新开启。`,
    );
  }

  const resolvedQueuePath = opts.queuePath !== undefined ? opts.queuePath : resolvedStatePath ? `${resolvedStatePath}.queue.json` : null;
  const taskQueue = new WorkstationTaskQueue({
    queuePath: resolvedQueuePath,
    dispatchCheckpointPath: resolvedDispatchWalPath,
    getRiskPauseKind: () => engine.getSnapshot().riskPaused?.kind,
    isBusy: () => engine.isRunning() || Boolean(engine.getSnapshot().riskPaused) || engine.isManuallyStopped(),
    onChange: () => { wsHub.broadcastJson({ type: "workstation_state", data: buildStatePayload() }); },
    executor: async (task) => {
      const p = task.payload;
      if (task.kind === "sync_orders") return engine.runOrdersAndStockCruise({ pullOnly: p.pullOnly === true });
      if (task.kind === "sync_stock") {
        return engine.runSafeStockCruise({
          ...(typeof p.horizonDays === "number" ? { horizonDays: p.horizonDays } : {}),
          ...(isRecord(p.shareWeights) ? { shareWeights: p.shareWeights as Record<string, number> } : {}),
        });
      }
      if (task.kind === "dispatch") return engine.executeDispatchWave(parseDispatchOptions(p, true));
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
  const syncLocalWebhookToCloudIfMissing = async (prefetchedSettings?: unknown): Promise<void> => {
    const liveCfg = engine.getConfig();
    const localUrl = (liveCfg.alertWebhookUrl ?? "").trim();
    const hasCreds = Boolean(liveCfg.cloudAdminToken.trim() || (liveCfg.deviceId?.trim() && liveCfg.deviceRefreshToken?.trim()));
    if (!localUrl || !hasCreds) return;
    try {
      const snap = (prefetchedSettings ?? (await cloud.invoke<{ alertWebhook?: { hasUrl?: boolean } }>("admin.getSettingsSnapshot", {}))) as
        | { alertWebhook?: { hasUrl?: boolean } }
        | null
        | undefined;
      if (snap && snap.alertWebhook && snap.alertWebhook.hasUrl === false) {
        await cloud.invoke("admin.setAlertWebhook", {
          url: localUrl,
          enabled: liveCfg.alertWebhookEnabled !== false,
        });
      }
    } catch {}
  };

  const startBootAutopilotAndQueue = () => {
    const bootSnap = taskQueue.getSnapshot();
    if (!engine.getSnapshot().riskPaused && !engine.isManuallyStopped()) {
      if (
        bootSnap.breakerState === "paused_auth" ||
        bootSnap.breakerState === "paused_captcha" ||
        (bootSnap.breakerState === "paused_manual" && engine.getConfig().autopilotEnabled)
      ) {
        taskQueue.resume(undefined, { includeDeadLetter: false });
      }
      const afterBootSnap = taskQueue.getSnapshot();
      if (afterBootSnap.breakerState === "closed" && afterBootSnap.counts.queued > 0) {
        void taskQueue.drain().catch(() => {});
      }
    }
    void syncLocalWebhookToCloudIfMissing();
  };
  if (!opts.deferAutostart) startBootAutopilotAndQueue();

  const okJson = (res: http.ServerResponse, data: unknown, extra?: Record<string, unknown>) => sendJson(res, 200, { ok: true, ...extra, data });
  const badReq = (res: http.ServerResponse, message: string, code = "VALIDATION_ERROR") => sendJson(res, 400, { ok: false, code, message });
  type RouteHandler = (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<void> | void;

  const handleConfig: RouteHandler = async (req, res) => {
    const body = await readJsonBody(req);
    for (const k of Object.keys(body)) {
      if (!KNOWN_CONFIG_KEYS.has(k)) return badReq(res, `不支持的工作站配置项：${k}`);
    }
    if (body.channelDriver !== undefined && body.channelDriver !== "ego_cdp" && body.channelDriver !== "doudian_openapi") {
      return badReq(res, `不支持的渠道驱动类型：${String(body.channelDriver)}`);
    }
    if (body.autopilotMode !== undefined && (typeof body.autopilotMode !== "string" || !VALID_AUTOPILOT_MODES.has(body.autopilotMode))) {
      return badReq(res, `不支持的自动驾驶档位：${String(body.autopilotMode)}`);
    }
    if (body.syncMode !== undefined && body.syncMode !== "auto" && body.syncMode !== "page_json" && body.syncMode !== "scheduled_csv") {
      return badReq(res, `不支持的同步模式：${String(body.syncMode)}`);
    }
    for (const k of PERSISTED_STRING_CONFIG_KEYS) {
      if (body[k] !== undefined && typeof body[k] !== "string") {
        return badReq(res, `${k} 必须为字符串`);
      }
    }
    if (body.alertWebhookUrl !== undefined) {
      const trimmed = (body.alertWebhookUrl as string).trim();
      if (trimmed && !isAllowedExternalEndpointUrl(trimmed)) return badReq(res, "Webhook 地址仅允许 https:// 或本机 localhost");
      body.alertWebhookUrl = trimmed;
    }
    for (const k of BOOL_CONFIG_KEYS) {
      if (body[k] !== undefined && typeof body[k] !== "boolean") return badReq(res, `${k} 必须为布尔值`);
    }
    for (const k of TIME_CST_CONFIG_KEYS) {
      if (body[k] !== undefined) {
        if (typeof body[k] !== "string" || !TIME_CST_RE.test(body[k].trim())) {
          return badReq(res, `${k} 必须为 HH:MM（24 小时制）`);
        }
        body[k] = body[k].trim();
      }
    }
    for (const k of POS_INT_CONFIG_KEYS) {
      if (body[k] !== undefined) {
        const v = body[k];
        if (typeof v !== "number" || !Number.isInteger(v) || !Number.isFinite(v) || v <= 0) {
          return badReq(res, `${k} 必须为正整数`);
        }
      }
    }
    const liveBefore = engine.getConfig();
    const effMorning = (typeof body.morningDispatchTimeCst === "string" ? body.morningDispatchTimeCst : liveBefore.morningDispatchTimeCst) ?? "10:30";
    const effMain = (typeof body.dispatchTimeCst === "string" ? body.dispatchTimeCst : liveBefore.dispatchTimeCst) ?? "15:30";
    if (effMorning >= effMain) {
      return badReq(res, `早班发件时间（${effMorning}）必须早于主发件时间（${effMain}）`);
    }
    if (typeof body.cloudEndpointUrl === "string") {
      const candidate = body.cloudEndpointUrl.trim();
      if (candidate && !isAllowedCloudEndpointUrl(candidate)) return badReq(res, `云端网关地址不在受信任白名单内：${candidate}`);
      body.cloudEndpointUrl = candidate;
    }
    if (typeof body.cloudAdminToken === "string") body.cloudAdminToken = body.cloudAdminToken.trim();
    if (typeof body.deviceId === "string") body.deviceId = body.deviceId.trim();
    if (typeof body.deviceRefreshToken === "string") body.deviceRefreshToken = body.deviceRefreshToken.trim();
    const snap = engine.updateConfig(body as Partial<WorkstationConfig>);
    const liveAfter = engine.getConfig();
    cloudEndpointUrl = liveAfter.cloudEndpointUrl.trim();
    cloudAdminToken = liveAfter.cloudAdminToken.trim();
    deviceId = (liveAfter.deviceId ?? "").trim();
    deviceRefreshToken = (liveAfter.deviceRefreshToken ?? "").trim();
    if (body.autopilotEnabled === true) {
      const qBreaker = taskQueue.getSnapshot().breakerState;
      if (qBreaker === "paused_manual" || ((qBreaker === "paused_auth" || qBreaker === "paused_captcha") && !engine.getSnapshot().riskPaused)) {
        taskQueue.resume(undefined, { includeDeadLetter: false });
        void taskQueue.drain().catch(() => {});
      }
    }
    const credsChanged =
      liveAfter.cloudEndpointUrl.trim() !== liveBefore.cloudEndpointUrl.trim() ||
      liveAfter.cloudAdminToken.trim() !== liveBefore.cloudAdminToken.trim() ||
      (liveAfter.deviceRefreshToken ?? "").trim() !== (liveBefore.deviceRefreshToken ?? "").trim();
    const webhookSubmitted = body.alertWebhookUrl !== undefined || body.alertWebhookEnabled !== undefined;
    const hasCloudCreds = Boolean(liveAfter.cloudAdminToken.trim() || ((liveAfter.deviceId ?? "").trim() && (liveAfter.deviceRefreshToken ?? "").trim()));
    let syncWarning: string | undefined;
    let syncedCloudSettings: unknown;
    if (credsChanged && hasCloudCreds && body.channelDriver === undefined) {
      try { syncedCloudSettings = await engine.syncCloudSettings(); } catch (err) { syncWarning = redactSensitiveText(errMsg(err)); }
    }
    if (webhookSubmitted && hasCloudCreds) {
      try {
        await cloud.invoke("admin.setAlertWebhook", {
          ...(body.alertWebhookUrl !== undefined ? { url: (liveAfter.alertWebhookUrl ?? "").trim() } : {}),
          enabled: liveAfter.alertWebhookEnabled !== false,
        });
      } catch (err) {
        const whWarn = `云端同步手机告警 Webhook 失败：${redactSensitiveText(errMsg(err))}`;
        syncWarning = syncWarning ? `${syncWarning}；${whWarn}` : whWarn;
      }
    } else if (credsChanged && hasCloudCreds && (liveAfter.alertWebhookUrl ?? "").trim()) {
      await syncLocalWebhookToCloudIfMissing(syncedCloudSettings);
    }
    sendJson(res, 200, { ok: true, data: snap, ...(syncWarning ? { syncWarning } : {}) });
  };

  const resumeQueueIfRecoveredFromRisk = () => {
    if (engine.getSnapshot().riskPaused || engine.isManuallyStopped()) return;
    const breaker = taskQueue.getSnapshot().breakerState;
    if (breaker === "paused_auth" || breaker === "paused_captcha") taskQueue.resume(undefined, { includeDeadLetter: false });
    void taskQueue.drain().catch(() => {});
  };
  const handleRiskResume: RouteHandler = (_req, res) => {
    engine.clearRiskPause();
    resumeQueueIfRecoveredFromRisk();
    okJson(res, buildStatePayload());
  };
  const handleRiskProbe: RouteHandler = async (req, res) => {
    const body = await readJsonBody(req);
    const probeRes = await engine.probeRiskRecovery({ humanConfirmed: Boolean(body.humanConfirmed) });
    resumeQueueIfRecoveredFromRisk();
    okJson(res, { ...probeRes, snapshot: buildStatePayload() });
  };
  const handleExportTrigger: RouteHandler = async (req, res) => {
    const body = await readJsonBody(req), rawKind = String(body.reportKind ?? "").trim();
    if (!VALID_EXPORT_KINDS.includes(rawKind as DoudianExportReportKind)) return badReq(res, `不支持的导出报表类型：${rawKind || "(空)"}`);
    const days = typeof body.lookbackDays === "number" && Number.isFinite(body.lookbackDays) ? body.lookbackDays : undefined;
    okJson(res, await engine.triggerExportAndIngest(rawKind as DoudianExportReportKind, days));
  };
  const handleHotFolderScan: RouteHandler = async (_req, res) => okJson(res, await engine.scanCsvHotFolder());
  const handleFrontierStatus: RouteHandler = (_req, res) => okJson(res, engine.getSnapshot().frontierStatus ?? { installed: false, wsReadyState: null, recentEvents: [] });
  const handleDeltaProbe: RouteHandler = async (_req, res) => okJson(res, await engine.runDeltaProbe());
  const drainResp = async (res: http.ServerResponse, base: Record<string, unknown>, awaitDrain: boolean) => {
    const drainSummary = awaitDrain ? await taskQueue.drain() : undefined;
    if (!awaitDrain) void taskQueue.drain().catch(() => {});
    okJson(res, { ...base, ...(drainSummary ? { drainSummary } : {}), queue: taskQueue.getSnapshot() });
  };

  const routes: Record<string, RouteHandler> = {
    "GET /api/workstation/status": (_req, res) => okJson(res, buildStatePayload(), { service: "wxtz-workstation", wsClients: wsHub.clientCount, openApiConfigured: Boolean(openApiDriver) }),
    "POST /api/workstation/config": handleConfig,
    "POST /api/config": handleConfig,
    "POST /api/workstation/alert/test": async (req, res) => {
      const body = await readJsonBody(req);
      let overrideUrl: string | undefined;
      if (body.webhookUrl !== undefined) {
        if (typeof body.webhookUrl !== "string") return badReq(res, "webhookUrl 必须为字符串");
        const trimmed = body.webhookUrl.trim();
        if (trimmed && !isAllowedExternalEndpointUrl(trimmed)) return badReq(res, "Webhook 地址仅允许 https:// 或本机 localhost");
        overrideUrl = trimmed || undefined;
      }
      okJson(res, await engine.sendTestAlertWebhook(overrideUrl));
    },
    "POST /api/workstation/sync-settings": async (_req, res) => { await engine.syncCloudSettings(); okJson(res, engine.getSnapshot()); },
    "GET /api/workstation/self-check": (_req, res) => okJson(res, engine.getLastSelfCheck() ?? null),
    "POST /api/workstation/self-check": async (req, res) => {
      const body = await readJsonBody(req), healedNotes: string[] = [], patch: Partial<WorkstationConfig> = {}, liveCfg = engine.getConfig();
      if (typeof body.cloudEndpointUrl === "string" && body.cloudEndpointUrl.trim() && body.cloudEndpointUrl.trim() !== liveCfg.cloudEndpointUrl.trim()) {
        const candidate = body.cloudEndpointUrl.trim();
        if (!isAllowedCloudEndpointUrl(candidate)) return badReq(res, `云端网关地址不在受信任白名单内：${candidate}`);
        patch.cloudEndpointUrl = candidate; healedNotes.push("已自动更新云端网关地址");
      }
      if (typeof body.cloudAdminToken === "string" && body.cloudAdminToken.trim() && body.cloudAdminToken.trim() !== liveCfg.cloudAdminToken.trim()) {
        patch.cloudAdminToken = body.cloudAdminToken.trim(); healedNotes.push("已自动刷新云端管理员凭证");
      }
      if (Object.keys(patch).length > 0) {
        engine.updateConfig(patch);
        const after = engine.getConfig();
        cloudEndpointUrl = after.cloudEndpointUrl.trim();
        cloudAdminToken = after.cloudAdminToken.trim();
      }
      okJson(res, await engine.runSelfCheck({ mode: body.mode === "full" ? "full" : "light", force: body.force === true, queueSnapshot: taskQueue.getSnapshot(), healedNotes }));
    },
    "POST /api/workstation/sync-readonly": async (_req, res) => okJson(res, await engine.runReadonlySixPageSweep()),
    "POST /api/workstation/sync-orders": async (req, res) => okJson(res, await engine.runOrdersAndStockCruise({ pullOnly: (await readJsonBody(req)).pullOnly === true })),
    "POST /api/workstation/sync-stock": async (req, res) => {
      const body = await readJsonBody(req);
      okJson(res, await engine.runSafeStockCruise({
        ...(typeof body.horizonDays === "number" ? { horizonDays: body.horizonDays } : {}),
        ...(isRecord(body.shareWeights) ? { shareWeights: body.shareWeights as Record<string, number> } : {}),
      }));
    },
    "POST /api/workstation/dispatch": async (req, res) => okJson(res, await engine.executeDispatchWave(parseDispatchOptions(await readJsonBody(req), true))),
    "POST /api/workstation/reconcile": async (_req, res) => okJson(res, await engine.reconcileParcelsAndBills()),
    "POST /api/workstation/create-product": async (req, res) => {
      const body = await readJsonBody(req), spec = (body.spec ?? body) as unknown as DoudianListingDraftSpec;
      if (!spec || typeof spec !== "object" || !Array.isArray(spec.skus)) return badReq(res, "建品请求缺少合法的 spec 与 skus 数组");
      const check = validateDoudianListingDraft(spec);
      if (!check.valid) return badReq(res, check.errors.join("；"));
      okJson(res, await engine.createProductFromTemplate(spec));
    },
    "POST /api/workstation/address-sync": async (req, res) => {
      const parsed = parseWeaverAddressSyncAction(await readJsonBody(req));
      if (!parsed.ok) return badReq(res, parsed.message);
      okJson(res, await engine.prepareWeaverAddressSync(parsed.action));
    },
    "POST /api/workstation/resolve-exception": async (req, res) => okJson(res, engine.resolveException(String((await readJsonBody(req)).id ?? ""))),
    "POST /api/workstation/dispatch-wal/resolve": async (req, res) => {
      if (engine.isRunning()) {
        return sendJson(res, 409, { ok: false, code: "WORKSTATION_BUSY", message: "工作站正在执行发件或对账任务，请等待当前任务结束后再解除锁定" });
      }
      const body = await readJsonBody(req);
      const weaverId = typeof body.weaverId === "string" ? body.weaverId.trim() : "";
      if (!weaverId) return badReq(res, "解除发件 WAL 卡单缺少必填字段 weaverId");
      const removed = removeDispatchCheckpoint(resolvedDispatchWalPath, weaverId);
      engine.resolveDispatchWalStuck(weaverId, removed);
      okJson(res, buildStatePayload());
    },
    "GET /api/workstation/queue": (_req, res) => okJson(res, taskQueue.getSnapshot()),
    "POST /api/workstation/queue/enqueue": async (req, res) => {
      const body = await readJsonBody(req), kind = String(body.kind ?? "") as WorkstationTaskKind;
      if (!VALID_TASK_KINDS.includes(kind)) return sendJson(res, 400, { ok: false, message: `无效的任务类型：${kind}` });
      const taskPayload = isRecord(body.payload) ? body.payload : {};
      if (kind === "address_sync") {
        const parsed = parseWeaverAddressSyncAction(taskPayload);
        if (!parsed.ok) return badReq(res, parsed.message);
      }
      const enq = taskQueue.enqueue({ kind, payload: taskPayload, ...(typeof body.idempotencyKey === "string" && body.idempotencyKey.trim() ? { idempotencyKey: body.idempotencyKey.trim() } : {}) });
      await drainResp(res, enq, body.awaitDrain === true);
    },
    "POST /api/workstation/queue/resume": async (req, res) => {
      const body = await readJsonBody(req);
      const taskId = typeof body.taskId === "string" && body.taskId.trim() ? body.taskId.trim() : undefined;
      const includeDeadLetter = typeof body.includeDeadLetter === "boolean" ? body.includeDeadLetter : Boolean(taskId);
      engine.clearManualStop();
      await drainResp(res, taskQueue.resume(taskId, { includeDeadLetter }), body.awaitDrain === true);
    },
    "POST /api/workstation/stop": (_req, res) => okJson(res, engine.stop()),
    "GET /api/workstation/risk-incidents": (_req, res, url) => {
      const rawLimit = Number(url.searchParams.get("limit") ?? 20);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 20;
      okJson(res, { incidents: forensics.listRecentIncidents(limit), incidentsDir: resolvedIncidentsDir || "" });
    },
    "POST /api/workstation/risk-pause/resume": handleRiskResume, "POST /api/risk-pause/resume": handleRiskResume,
    "POST /api/workstation/risk-pause/probe": handleRiskProbe, "POST /api/risk-pause/probe": handleRiskProbe,
    "POST /api/workstation/export/trigger": handleExportTrigger, "POST /api/export/trigger": handleExportTrigger,
    "POST /api/workstation/csv-hotfolder/scan": handleHotFolderScan, "POST /api/csv-hotfolder/scan": handleHotFolderScan,
    "GET /api/workstation/frontier/status": handleFrontierStatus, "GET /api/frontier/status": handleFrontierStatus,
    "POST /api/workstation/delta-probe": handleDeltaProbe, "POST /api/delta-probe": handleDeltaProbe,
    "POST /api/workstation/xlsx/product": async (req, res) => {
      const body = await readJsonBody(req);
      sendXlsx(res, generateProductImportXlsx((Array.isArray(body.specs) ? body.specs : [body.spec ?? body]) as DoudianListingDraftSpec[]));
    },
    "POST /api/workstation/xlsx/stock": async (req, res) => {
      const body = await readJsonBody(req);
      sendXlsx(res, generateStockUpdateXlsx((Array.isArray(body.targets) ? body.targets : []) as StockSyncTarget[]));
    },
  };

  const server = http.createServer((req, res) => {
    const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const originAllowed = isAllowedWorkstationOrigin(reqOrigin, cloudEndpointUrl);
    if (reqOrigin && originAllowed) {
      res.setHeader("Access-Control-Allow-Origin", reqOrigin);
      res.setHeader("Vary", "Origin");
      if (req.headers["access-control-request-private-network"] === "true") res.setHeader("Access-Control-Allow-Private-Network", "true");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Workstation-Token");
    if (!originAllowed) return sendJson(res, 403, { ok: false, message: "禁止不受信任来源访问本地抖店工作站" });
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    if (!isLoopbackHost(req.socket?.remoteAddress)) return sendJson(res, 403, { ok: false, message: "本地工作站守护接口仅允许本机回环访问" });

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    if (req.method === "GET" && p === "/health") return sendJson(res, 200, { ok: true, status: "ok", authRequired: true });
    if (p.startsWith("/api/")) {
      const provided = typeof req.headers["x-workstation-token"] === "string" ? req.headers["x-workstation-token"].trim() : "";
      if (!timingSafeTokenEquals(provided, workstationToken)) {
        return sendJson(res, 401, { ok: false, code: "UNAUTHORIZED", message: "缺少或无效的本地工作站访问令牌 X-Workstation-Token" });
      }
    }

    const handler = routes[`${req.method} ${p}`];
    if (!handler) return sendJson(res, 404, { ok: false, message: `Unknown workstation route ${req.method} ${p}` });
    void Promise.resolve(handler(req, res, url)).catch((err: unknown) => {
      const rawMsg = errMsg(err);
      if (rawMsg.startsWith("RISK_PAUSED:")) return sendJson(res, 409, { ok: false, code: "RISK_PAUSED", message: redactSensitiveText(rawMsg) });
      sendJson(res, 500, { ok: false, message: redactSensitiveText(rawMsg) });
    });
  });

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => { try { socket.destroy(); } catch {} });
    const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!isLoopbackHost(req.socket?.remoteAddress) || !isAllowedWorkstationOrigin(reqOrigin, cloudEndpointUrl)) {
      try { socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); } catch {}
      socket.destroy();
      return;
    }
    const upgradeUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const wsToken = (typeof req.headers["x-workstation-token"] === "string" ? req.headers["x-workstation-token"].trim() : "") || (upgradeUrl.searchParams.get("token") ?? "").trim();
    if (!timingSafeTokenEquals(wsToken, workstationToken)) {
      try { socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); } catch {}
      socket.destroy();
      return;
    }
    wsHub.handleUpgrade(req, socket, JSON.stringify({ type: "workstation_state", data: buildStatePayload() }), head);
  });

  const start = () => {
    engine.start();
    startBootAutopilotAndQueue();
  };

  return {
    server, engine, wsHub, adapter, taskQueue, forensics, workstationToken, start,
    waitForCloudIdle: (timeoutMs?: number) => httpCloudClient?.waitForIdle(timeoutMs) ?? Promise.resolve(),
    closeTransport: () => { engine.dispose(); taskQueue.dispose(); return transport.close?.(); },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const rawPort = Number(env.WXTZ_WORKSTATION_PORT ?? 3881);
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 3881;
  const rawHost = String(env.WXTZ_WORKSTATION_HOST ?? "127.0.0.1").trim();
  const host = rawHost === "127.0.0.1" || rawHost === "localhost" || rawHost === "::1" ? rawHost : "127.0.0.1";
  const cliStatePath = resolveWorkstationStatePath({}, env);
  let releaseInstanceLock: (() => void) | undefined;
  if (cliStatePath) {
    const lockRes = acquireWorkstationInstanceLock(cliStatePath, process.pid);
    if (!lockRes.acquired) {
      console.error(`[wxtz-workstation] 已有实例正在运行（pid=${lockRes.holderPid}，锁文件=${lockRes.lockPath}），本进程安全退出`);
      process.exit(1);
    }
    releaseInstanceLock = lockRes.release;
    process.on("exit", () => releaseInstanceLock?.());
  }
  let shuttingDown = false;
  let caffeinateProc: ChildProcess | undefined;
  let caffeinateRespawnTimer: NodeJS.Timeout | undefined;
  const spawnCaffeinate = () => {
    if (shuttingDown || process.platform !== "darwin" || env.WXTZ_SIM_ONLY === "1" || env.WXTZ_DISABLE_CAFFEINATE === "1") return;
    try {
      const child = spawn("/usr/bin/caffeinate", ["-i", "-s", "-w", String(process.pid)], {
        stdio: "ignore",
        detached: false,
      });
      child.on("error", () => {});
      child.on("exit", () => {
        if (caffeinateProc === child) caffeinateProc = undefined;
        if (!shuttingDown && !caffeinateRespawnTimer) {
          caffeinateRespawnTimer = setTimeout(() => {
            caffeinateRespawnTimer = undefined;
            spawnCaffeinate();
          }, 5_000);
          caffeinateRespawnTimer.unref?.();
        }
      });
      child.unref();
      caffeinateProc = child;
    } catch {}
  };
  spawnCaffeinate();
  const { server, engine, taskQueue, wsHub, start, waitForCloudIdle, closeTransport } = createWorkstationServer({
    port, host,
    deferAutostart: true,
    ...(cliStatePath ? { statePath: cliStatePath } : {}),
    ...(env.WXTZ_QUEUE_PATH?.trim() ? { queuePath: env.WXTZ_QUEUE_PATH.trim() } : {}),
    ...(env.WXTZ_DISPATCH_WAL_PATH?.trim() ? { dispatchCheckpointPath: env.WXTZ_DISPATCH_WAL_PATH.trim() } : {}),
    ...(env.WXTZ_OVERRIDE_PATH?.trim() ? { overridePath: env.WXTZ_OVERRIDE_PATH.trim() } : {}),
    ...(env.WXTZ_HOT_FOLDER_DIR?.trim() ? { initialConfig: { csvHotFolderDir: env.WXTZ_HOT_FOLDER_DIR.trim() } } : {}),
  });
  server.on("error", (err: NodeJS.ErrnoException) => {
    console.error(`[wxtz-workstation] HTTP 服务监听失败（${err.code ?? err.message}）：${err.message}`);
    shuttingDown = true;
    if (caffeinateRespawnTimer) clearTimeout(caffeinateRespawnTimer);
    try { caffeinateProc?.kill(); } catch {}
    try { wsHub.closeAll(); } catch {}
    void Promise.resolve().then(() => closeTransport?.()).catch(() => {}).finally(() => {
      releaseInstanceLock?.();
      process.exit(1);
    });
    setTimeout(() => { releaseInstanceLock?.(); process.exit(1); }, 1000).unref();
  });
  server.listen(port, host, () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    start();
    console.log(`[wxtz-workstation] READY http://${host}:${actualPort} (ws://${host}:${actualPort})`);
  });
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (caffeinateRespawnTimer) clearTimeout(caffeinateRespawnTimer);
    try { caffeinateProc?.kill(); } catch {}
    try { engine.dispose(); } catch {}
    try { taskQueue.dispose(); } catch {}
    wsHub.closeAll();
    try { server.closeIdleConnections?.(); } catch {}
    const closeServer = () => new Promise<void>((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
    void closeServer()
      .catch(() => {})
      .then(() => Promise.allSettled([engine.waitForIdle(2_000), taskQueue.waitForIdle(2_000), waitForCloudIdle(2_000)]))
      .then(() => closeTransport?.())
      .catch(() => {})
      .finally(() => {
        releaseInstanceLock?.();
        process.exit(0);
      });
    setTimeout(() => { releaseInstanceLock?.(); process.exit(0); }, 3500).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

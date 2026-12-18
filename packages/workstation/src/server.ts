import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  inferEnvStageFromUrl,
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
import {
  WorkstationAutopilotEngine,
  type CloudWorkstationSettings,
  type ProdSwitchStatusSnapshot,
  type WorkstationConfig,
} from "./autopilotEngine.ts";
import { isBlockedProdCredentialWipe } from "./engine/livenessGuard.ts";
import { BrowserSession } from "./browserSession.ts"; import { SalesChannelAdapter } from "./channelRouter.ts";
import { DoudianEgoCdpDriver, type WorkstationCloudClient } from "./drivers/egoCdpDriver.ts";
import { DoudianOpenApiDriver, type DoudianOpenApiConfig } from "./drivers/openApiDriver.ts";
import { RiskForensicsStore, isLoopbackHttpUrl, redactSensitiveText } from "./ego/riskForensics.ts";
import { createEgoCliTransport, type EgoBrowserTransport } from "./egoDriver.ts";
import { attachCliLifecycleGuards, recordBootAndCheckRestartStorm } from "./engine/processGuards.ts";
import { errMsg, isRecord } from "./fsUtils.ts";
import { DEFAULT_FALLBACK_CARRIER, DEFAULT_MAX_FREIGHT_FEN, DEFAULT_PRIMARY_CARRIER } from "./rules/shipDefaults.ts";
import {
  DEFAULT_PROD_CLOUD_ENDPOINT_URL,
  PERSISTED_STRING_CONFIG_KEYS,
  clearSubmittedAuditCheckpoints,
  loadPendingDispatchCheckpoints,
  loadWorkstationStateWithBackup,
  removeDispatchCheckpoint,
  saveWorkstationState,
  type EnvRuntimeSlotKey,
  type PersistedEnvRuntimeSlot,
  type PersistedProdCloudProfile,
  type PersistedRiskPauseState,
} from "./stateStore.ts";
import { WorkstationTaskQueue, type WorkstationTaskKind } from "./taskQueue.ts";
import type { WorkstationDispatchWaveOptions } from "./writers/dispatchWriter.ts";
import { MinimalWsHub } from "./wsServer.ts";
import { generateProductImportXlsx, generateStockUpdateXlsx } from "./xlsxFallback.ts";

export { DEFAULT_PROD_CLOUD_ENDPOINT_URL, isCloudAuthRejection };
export type { PersistedProdCloudProfile, ProdSwitchStatusSnapshot };

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const DEFAULT_WORKSTATION_HOME_DIR = path.join(os.homedir(), ".wxtz-workstation");
const DEFAULT_OVERRIDE_PATH = path.join(DEFAULT_WORKSTATION_HOME_DIR, "locators.override.json");
export const DEFAULT_STATE_PATH = path.join(DEFAULT_WORKSTATION_HOME_DIR, "workstation-state.json");
const DEFAULT_HOT_FOLDER_DIR = path.join(DEFAULT_WORKSTATION_HOME_DIR, "csv-hotfolder");
const LEGACY_LOCAL_DEV_OVERRIDE_PATH = path.join(REPO_ROOT, ".local-dev", "locators.override.json");
const LEGACY_LOCAL_DEV_STATE_PATH = path.join(REPO_ROOT, ".local-dev", "workstation-state.json");
const LEGACY_LOCAL_DEV_HOT_FOLDER_DIR = path.join(REPO_ROOT, ".local-dev", "csv-hotfolder");

function atomicCopyFile0600(srcPath: string, dstPath: string, transformText?: (raw: string) => string): boolean {
  if (!fs.existsSync(srcPath) || fs.existsSync(dstPath)) return false;
  fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
  const raw = fs.readFileSync(srcPath, "utf8");
  const out = transformText ? transformText(raw) : raw;
  const tmpPath = `${dstPath}.migrating-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmpPath, out, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, dstPath);
  return true;
}

export function migrateLegacyWorkstationStateIfNeeded(params?: {
  targetStatePath?: string;
  legacyStatePath?: string;
  targetOverridePath?: string;
  legacyOverridePath?: string;
  targetHotFolderDir?: string;
  legacyHotFolderDir?: string;
}): { migrated: boolean } {
  const targetStatePath = params?.targetStatePath ?? DEFAULT_STATE_PATH;
  const legacyStatePath = params?.legacyStatePath ?? LEGACY_LOCAL_DEV_STATE_PATH;
  const targetOverridePath = params?.targetOverridePath ?? DEFAULT_OVERRIDE_PATH;
  const legacyOverridePath = params?.legacyOverridePath ?? LEGACY_LOCAL_DEV_OVERRIDE_PATH;
  const targetHotFolderDir = params?.targetHotFolderDir ?? DEFAULT_HOT_FOLDER_DIR;
  const legacyHotFolderDir = params?.legacyHotFolderDir ?? LEGACY_LOCAL_DEV_HOT_FOLDER_DIR;
  if (path.resolve(targetStatePath) === path.resolve(legacyStatePath)) return { migrated: false };
  if (fs.existsSync(targetStatePath) || !fs.existsSync(legacyStatePath)) return { migrated: false };

  const migratedState = atomicCopyFile0600(legacyStatePath, targetStatePath, (raw) => {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isRecord(parsed) && isRecord(parsed.config) && parsed.config.csvHotFolderDir === legacyHotFolderDir) {
        return JSON.stringify({ ...parsed, config: { ...parsed.config, csvHotFolderDir: targetHotFolderDir } }, null, 2);
      }
    } catch {}
    return raw;
  });
  if (!migratedState || !fs.existsSync(targetStatePath)) return { migrated: false };

  const companionPairs: Array<[string, string]> = [
    [`${legacyStatePath}.queue.json`, `${targetStatePath}.queue.json`],
    [`${legacyStatePath}.dispatch-wal.json`, `${targetStatePath}.dispatch-wal.json`],
    [legacyOverridePath, targetOverridePath],
  ];
  for (const [src, dst] of companionPairs) {
    try {
      if (atomicCopyFile0600(src, dst) && fs.existsSync(dst)) fs.unlinkSync(src);
    } catch {}
  }
  try {
    fs.unlinkSync(legacyStatePath);
  } catch {}
  return { migrated: true };
}

const BOOL_CONFIG_KEYS = [
  "autopilotEnabled", "enableAutoStockCruise",
  "onlinePostDirectRpc", "enableFrontierPush", "autoCancelUnpickedRefunds",
  "autoSkipBadAddress", "autoResumeAfterVerify", "autoReconcileDaily", "desktopNotifyEnabled", "alertWebhookEnabled",
  "prodEndpointLocked",
] as const;
const TIME_CST_CONFIG_KEYS = ["reconcileTimeCst", "morningDispatchTimeCst", "dispatchTimeCst"] as const;
const TIME_CST_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const POS_INT_CONFIG_KEYS = ["syncIntervalMin", "maxFreightFen"] as const;
const VALID_AUTOPILOT_MODES = new Set<string>(["assist_fill", "confirm_once", "full_auto"]);
const VALID_TASK_KINDS: readonly WorkstationTaskKind[] = ["sync_orders", "sync_stock", "dispatch", "reconcile", "address_sync", "create_product"];
const VALID_EXPORT_KINDS: readonly DoudianExportReportKind[] = ["orders", "aftersales", "parcels", "shipping_bills"];
const ENV_SLOT_FIELD_KEYS = [
  "dailySchedule",
  "dailySlotFailures",
  "syncCursors",
  "lastDeltaProbe",
  "lastAutoStockCruiseAt",
  "lastSyncedTargetStockBySku",
  "cloudSettings",
  "processedCsvHashes",
] as const;
type EnvSlotFieldKey = (typeof ENV_SLOT_FIELD_KEYS)[number];
const ENV_SLOT_FIELD_KEY_SET: ReadonlySet<string> = new Set<string>(ENV_SLOT_FIELD_KEYS);
const ENV_SLOT_RECORD_DEFAULT_KEYS = new Set<EnvSlotFieldKey>(["dailySchedule", "dailySlotFailures", "syncCursors", "processedCsvHashes"]);

function buildEnvRuntimeSlotFromSource(source: Partial<Record<EnvSlotFieldKey, unknown>>): PersistedEnvRuntimeSlot {
  const slot: PersistedEnvRuntimeSlot = {};
  const slotRecord = slot as Record<EnvSlotFieldKey, unknown>;
  for (const key of ENV_SLOT_FIELD_KEYS) {
    const val = source[key];
    if (key === "lastAutoStockCruiseAt") {
      if (typeof val === "number" && val > 0) slotRecord[key] = val;
    } else if (key === "lastDeltaProbe" || key === "cloudSettings") {
      if (val && typeof val === "object") slotRecord[key] = { ...(val as Record<string, unknown>) };
    } else if (val && typeof val === "object" && Object.keys(val as Record<string, unknown>).length > 0) {
      slotRecord[key] = { ...(val as Record<string, unknown>) };
    }
  }
  return slot;
}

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
  nowFn?: () => number;
}

const nonEmptyStr = (...candidates: Array<string | undefined>): string => {
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) return c.trim();
  }
  return "";
};

interface CloudEndpointCallResult<T = unknown> {
  ok?: boolean;
  data?: T;
  code?: string;
  message?: string;
}

async function callCloudEndpointOnce<T = unknown>(
  endpoint: string,
  token: string,
  action: string,
  payload: Record<string, unknown>,
): Promise<CloudEndpointCallResult<T>> {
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
    const fallbackCode = res.status === 401 ? "UNAUTHORIZED" : res.status === 403 ? "FORBIDDEN" : `HTTP_${res.status}`;
    return {
      ok: false,
      code: typeof parsed.code === "string" && parsed.code.trim() ? parsed.code.trim() : fallbackCode,
      message: typeof parsed.message === "string" ? parsed.message : `Cloud HTTP ${res.status}`,
    };
  }
  return parsed as CloudEndpointCallResult<T>;
}

function extractCloudErrorInfo(err: unknown): { code?: string; message: string } {
  const message = errMsg(err);
  if (err !== null && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string") {
    return { code: (err as { code: string }).code.trim(), message };
  }
  const m = /^\s*\[([A-Z0-9_]+)\]\s*(.*)$/i.exec(message);
  return m ? { code: m[1]!.trim(), message: m[2]!.trim() || message } : { message };
}

type SharedRefreshResult =
  | { ok: true; token: string; refreshToken: string; deviceId: string }
  | { ok: false; isAuthRejection: boolean; message: string };

type RunSharedRefreshSessionFn = (params: {
  endpoint: string;
  deviceId: string;
  refreshToken: string;
  invokeRefresh: () => Promise<SharedRefreshResult>;
}) => Promise<SharedRefreshResult>;

function createHttpCloudClient(opts: {
  getEndpoint: () => string;
  getToken: () => string;
  getDeviceId: () => string;
  getRefreshToken: () => string;
  runSharedRefreshSession: RunSharedRefreshSessionFn;
  onTokenRefreshed: (next: { token: string; refreshToken?: string; deviceId?: string }) => void;
}): WorkstationCloudClient & { waitForIdle(timeoutMs?: number): Promise<void> } {
  const inflightCalls = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflightCalls.add(p);
    return p.finally(() => { inflightCalls.delete(p); });
  };
  const callOnce = callCloudEndpointOnce;

  const refreshSingleFlight = async (endpoint: string, failedToken: string): Promise<string | null> => {
    if (opts.getEndpoint().trim() !== endpoint) return null;
    const currentToken = opts.getToken().trim();
    if (currentToken && currentToken !== failedToken) return currentToken;
    const sentDeviceId = opts.getDeviceId().trim();
    const sentRefreshToken = opts.getRefreshToken().trim();
    if (!sentDeviceId || !sentRefreshToken) return null;

    const refreshed = await track(
      opts.runSharedRefreshSession({
        endpoint,
        deviceId: sentDeviceId,
        refreshToken: sentRefreshToken,
        invokeRefresh: async () => {
          try {
            const json = await callOnce<{ token?: string; refreshToken?: string; deviceId?: string }>(
              endpoint, "", "admin.refreshSession", { deviceId: sentDeviceId, refreshToken: sentRefreshToken },
            );
            if (!json.ok) {
              const msg = typeof json.message === "string" && json.message.trim() ? json.message.trim() : "云端免密续期失败";
              return { ok: false, isAuthRejection: isCloudAuthRejection(json.code, msg), message: redactSensitiveText(msg) };
            }
            const nextToken = typeof json.data?.token === "string" ? json.data.token.trim() : "";
            if (!nextToken) {
              return { ok: false, isAuthRejection: true, message: "云端免密续期未返回有效令牌" };
            }
            const nextRefresh =
              typeof json.data?.refreshToken === "string" && json.data.refreshToken.trim()
                ? json.data.refreshToken.trim()
                : sentRefreshToken;
            const nextDevId =
              typeof json.data?.deviceId === "string" && json.data.deviceId.trim()
                ? json.data.deviceId.trim()
                : sentDeviceId;
            return { ok: true, token: nextToken, refreshToken: nextRefresh, deviceId: nextDevId };
          } catch (err) {
            return { ok: false, isAuthRejection: false, message: redactSensitiveText(errMsg(err)) };
          }
        },
      }),
    );

    if (opts.getEndpoint().trim() !== endpoint) return null;
    if (!refreshed.ok) return null;
    const curDevId = opts.getDeviceId().trim();
    const curRefresh = opts.getRefreshToken().trim();
    if (curDevId === sentDeviceId && curRefresh === sentRefreshToken) {
      opts.onTokenRefreshed({
        token: refreshed.token,
        ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
        deviceId: refreshed.deviceId,
      });
      return refreshed.token;
    }
    if (curDevId === refreshed.deviceId && curRefresh === refreshed.refreshToken && opts.getToken().trim() === refreshed.token) {
      return refreshed.token;
    }
    return null;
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
  if (resolvedStatePath && path.resolve(resolvedStatePath) === path.resolve(DEFAULT_STATE_PATH)) {
    migrateLegacyWorkstationStateIfNeeded({ targetStatePath: resolvedStatePath, targetOverridePath: overridePath });
  }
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
  const buildProdProfile = (input: {
    cloudEndpointUrl: string;
    cloudAdminToken?: string;
    deviceId?: string;
    deviceRefreshToken?: string;
    autopilotEnabled?: boolean;
    autopilotMode?: WorkstationConfig["autopilotMode"];
  }): PersistedProdCloudProfile => {
    const token = (input.cloudAdminToken ?? "").trim();
    const devId = (input.deviceId ?? "").trim();
    const refresh = (input.deviceRefreshToken ?? "").trim();
    return {
      cloudEndpointUrl: input.cloudEndpointUrl.trim(),
      ...(token ? { cloudAdminToken: token } : {}),
      ...(devId ? { deviceId: devId } : {}),
      ...(refresh ? { deviceRefreshToken: refresh } : {}),
      ...(typeof input.autopilotEnabled === "boolean" ? { autopilotEnabled: input.autopilotEnabled } : {}),
      ...(input.autopilotMode ? { autopilotMode: input.autopilotMode } : {}),
      updatedAt: Date.now(),
    };
  };

  let initialProdProfile: PersistedProdCloudProfile | undefined = persisted.prodProfile
    ? { ...persisted.prodProfile }
    : undefined;
  let _hydratedProdProfile = false;
  if (!initialProdProfile) {
    if (inferEnvStageFromUrl(cloudEndpointUrl) === "prod") {
      initialProdProfile = buildProdProfile({
        cloudEndpointUrl,
        cloudAdminToken,
        deviceId,
        deviceRefreshToken,
      });
      _hydratedProdProfile = true;
    } else if (deviceId && deviceRefreshToken) {
      initialProdProfile = buildProdProfile({
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        deviceId,
        deviceRefreshToken,
      });
      _hydratedProdProfile = true;
    }
  }

  const toEnvSlotKey = (rawUrl: string): EnvRuntimeSlotKey => {
    const stage = inferEnvStageFromUrl(rawUrl);
    return stage === "prod" || stage === "staging" ? stage : "local";
  };
  const initialSlotKey = toEnvSlotKey(cloudEndpointUrl);
  const initialEnvSlots: Partial<Record<EnvRuntimeSlotKey, PersistedEnvRuntimeSlot>> = { ...(persisted.envSlots ?? {}) };
  const legacyBootSlot: PersistedEnvRuntimeSlot = buildEnvRuntimeSlotFromSource(persisted);
  const activeBootSlot: PersistedEnvRuntimeSlot = initialEnvSlots[initialSlotKey] ?? legacyBootSlot;
  if (!initialEnvSlots[initialSlotKey] && Object.keys(activeBootSlot).length > 0) {
    initialEnvSlots[initialSlotKey] = activeBootSlot;
  }

  const state = {
    prodProfile: initialProdProfile,
    envSlots: initialEnvSlots,
    cloudSettings: undefined as CloudWorkstationSettings | undefined,
    learnedProductIdBySku: { ...(persisted.learnedProductIdBySku ?? {}) } as Record<string, string>,
    dailySchedule: {} as NonNullable<PersistedEnvRuntimeSlot["dailySchedule"]>,
    dailySlotFailures: {} as NonNullable<PersistedEnvRuntimeSlot["dailySlotFailures"]>,
    syncCursors: {} as NonNullable<PersistedEnvRuntimeSlot["syncCursors"]>,
    processedCsvHashes: {} as Record<string, number>,
    lastDeltaProbe: undefined as DoudianDeltaProbeSnapshot | undefined,
    exportCooldownUntil: { ...(persisted.exportCooldownUntil ?? {}) } as Partial<Record<DoudianExportReportKind, number>>,
    pendingExportTasks: { ...(persisted.pendingExportTasks ?? {}) } as Partial<Record<DoudianExportReportKind, string>>,
    pendingExportTaskMeta: { ...(persisted.pendingExportTaskMeta ?? {}) } as Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>,
    riskPaused: persisted.riskPaused ? { ...persisted.riskPaused } : (undefined as PersistedRiskPauseState | undefined),
    lastAutoStockCruiseAt: undefined as number | undefined,
    lastSyncedTargetStockBySku: undefined as Record<string, number> | undefined,
    bootTimestamps: persisted.bootTimestamps ? [...persisted.bootTimestamps] : ([] as number[]),
  };
  const nowFn = opts.nowFn ?? Date.now;
  const restartStormCheck = resolvedStatePath ? recordBootAndCheckRestartStorm(persisted.bootTimestamps, nowFn()) : undefined;
  if (restartStormCheck) state.bootTimestamps = restartStormCheck.bootTimestamps;
  const applyEnvSlotToState = (slot: PersistedEnvRuntimeSlot) => {
    const stateRecord = state as Record<EnvSlotFieldKey, unknown>;
    const slotRecord = slot as Record<EnvSlotFieldKey, unknown>;
    for (const key of ENV_SLOT_FIELD_KEYS) {
      const val = slotRecord[key];
      if (key === "lastAutoStockCruiseAt") {
        stateRecord[key] = typeof val === "number" ? val : undefined;
      } else if (ENV_SLOT_RECORD_DEFAULT_KEYS.has(key)) {
        stateRecord[key] = val && typeof val === "object" ? { ...(val as Record<string, unknown>) } : {};
      } else {
        stateRecord[key] = val && typeof val === "object" ? { ...(val as Record<string, unknown>) } : undefined;
      }
    }
  };
  applyEnvSlotToState(activeBootSlot);
  let engineRef: WorkstationAutopilotEngine | undefined;
  let preserveProdProfileCredsInPersist = false;

  const syncActiveEnvSlot = (explicitKey?: EnvRuntimeSlotKey) => {
    const key = explicitKey ?? toEnvSlotKey(engineRef?.getConfig().cloudEndpointUrl ?? cloudEndpointUrl);
    const slot = buildEnvRuntimeSlotFromSource(state);
    if (Object.keys(slot).length > 0) state.envSlots[key] = slot;
    else delete state.envSlots[key];
  };

  const syncProdProfileFromLiveConfig = (
    cfg: {
      cloudEndpointUrl: string;
      cloudAdminToken?: string;
      deviceId?: string;
      deviceRefreshToken?: string;
      autopilotEnabled?: boolean;
      autopilotMode?: WorkstationConfig["autopilotMode"];
    },
    syncOpts?: { preserveRotatedCreds?: boolean },
  ) => {
    const ep = cfg.cloudEndpointUrl.trim();
    if (inferEnvStageFromUrl(ep) !== "prod") return;
    const keepProfileCreds = Boolean(
      syncOpts?.preserveRotatedCreds &&
      state.prodProfile &&
      state.prodProfile.cloudEndpointUrl === ep &&
      state.prodProfile.deviceRefreshToken?.trim(),
    );
    state.prodProfile = buildProdProfile({
      cloudEndpointUrl: ep,
      cloudAdminToken: keepProfileCreds ? (state.prodProfile!.cloudAdminToken ?? cfg.cloudAdminToken) : cfg.cloudAdminToken,
      deviceId: keepProfileCreds ? (state.prodProfile!.deviceId ?? cfg.deviceId) : cfg.deviceId,
      deviceRefreshToken: keepProfileCreds ? state.prodProfile!.deviceRefreshToken : cfg.deviceRefreshToken,
      autopilotEnabled: typeof cfg.autopilotEnabled === "boolean" ? cfg.autopilotEnabled : state.prodProfile?.autopilotEnabled,
      autopilotMode: cfg.autopilotMode ?? state.prodProfile?.autopilotMode,
    });
  };

  const pendingStateSaveErrors: Array<{ statePath: string; reason: string }> = [];
  const persistNow = (cfgOverride?: WorkstationConfig) => {
    const ok = saveWorkstationState(resolvedStatePath, {
      config: cfgOverride ?? engineRef?.getConfig() ?? { ...mergedInit, cloudEndpointUrl, cloudAdminToken, deviceId, deviceRefreshToken, alertWebhookUrl: initialAlertWebhookUrl },
      ...(state.prodProfile ? { prodProfile: state.prodProfile } : {}),
      ...(Object.keys(state.envSlots).length ? { envSlots: state.envSlots } : {}),
      ...buildEnvRuntimeSlotFromSource(state),
      learnedProductIdBySku: state.learnedProductIdBySku,
      workstationToken,
      ...(Object.keys(state.exportCooldownUntil).length ? { exportCooldownUntil: state.exportCooldownUntil } : {}),
      ...(Object.keys(state.pendingExportTasks).length ? { pendingExportTasks: state.pendingExportTasks } : {}),
      ...(Object.keys(state.pendingExportTaskMeta).length ? { pendingExportTaskMeta: state.pendingExportTaskMeta } : {}),
      ...(state.riskPaused ? { riskPaused: state.riskPaused } : {}),
      ...(state.bootTimestamps.length ? { bootTimestamps: state.bootTimestamps } : {}),
    }, {
      onWriteError: (info) => {
        if (engineRef) engineRef.recordPersistenceFailure("state_save", info.statePath, info.reason);
        else pendingStateSaveErrors.push(info);
      },
    });
    return ok;
  };
  const patchState = <K extends keyof typeof state>(key: K, val: (typeof state)[K]) => {
    state[key] = val;
    if (ENV_SLOT_FIELD_KEY_SET.has(key)) {
      syncActiveEnvSlot();
    }
    persistNow();
  };
  if (resolvedStatePath) persistNow();

  let inflightRefreshSession: { endpoint: string; promise: Promise<SharedRefreshResult> } | null = null;
  const runSharedRefreshSession: RunSharedRefreshSessionFn = async (params) => {
    const endpoint = params.endpoint.trim();
    if (inflightRefreshSession && inflightRefreshSession.endpoint === endpoint) {
      return inflightRefreshSession.promise;
    }
    const promise = params.invokeRefresh().finally(() => {
      if (inflightRefreshSession?.promise === promise) inflightRefreshSession = null;
    });
    inflightRefreshSession = { endpoint, promise };
    return promise;
  };

  const httpCloudClient = opts.cloudClient ? undefined : createHttpCloudClient({
    getEndpoint: () => cloudEndpointUrl,
    getToken: () => cloudAdminToken,
    getDeviceId: () => deviceId,
    getRefreshToken: () => deviceRefreshToken,
    runSharedRefreshSession,
    onTokenRefreshed: (next) => {
      cloudAdminToken = next.token;
      if (next.refreshToken) deviceRefreshToken = next.refreshToken;
      if (next.deviceId) deviceId = next.deviceId;
      syncProdProfileFromLiveConfig({ cloudEndpointUrl, cloudAdminToken, deviceId, deviceRefreshToken });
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
  const isLiveDoudianTarget = Boolean(resolvedDoudianOrigin && !isLoopbackHttpUrl(resolvedDoudianOrigin));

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

  const browserSession = new BrowserSession({ nowFn: opts.nowFn });
  const egoDriver = new DoudianEgoCdpDriver({ transport, cloud, browserSession,
    doudianShopId: mergedInit.doudianShopId ?? "D1",
    primaryCarrier: mergedInit.primaryCarrier ?? DEFAULT_PRIMARY_CARRIER,
    fallbackCarrier: mergedInit.fallbackCarrier ?? DEFAULT_FALLBACK_CARRIER,
    maxFreightFen: mergedInit.maxFreightFen ?? DEFAULT_MAX_FREIGHT_FEN,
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
    ? new DoudianOpenApiDriver({
      config: envOpenApi,
      cloud,
      dispatchFallback: egoDriver,
      getLiveShopId: () => engineRef?.getConfig().doudianShopId,
      getCloudEndpointUrl: () => engineRef?.getConfig().cloudEndpointUrl ?? "",
      getEnvStage: () => engineRef?.getCloudEnvStage(),
    })
    : undefined;
  const initialDriver: ChannelDriverKind = mergedInit.channelDriver === "doudian_openapi" && openApiDriver ? "doudian_openapi" : "ego_cdp";
  const adapter = new SalesChannelAdapter({ activeDriver: initialDriver, egoDriver, ...(openApiDriver ? { openApiDriver } : {}) });

  const wsHub = new MinimalWsHub();
  let taskQueueRef: WorkstationTaskQueue | undefined;
  const buildProdSwitchStatus = (liveCfg: WorkstationConfig): ProdSwitchStatusSnapshot => {
    const isCurrentlyProd = inferEnvStageFromUrl(liveCfg.cloudEndpointUrl) === "prod";
    const profile = state.prodProfile;
    const prodEndpointUrl =
      profile?.cloudEndpointUrl ||
      (isCurrentlyProd ? liveCfg.cloudEndpointUrl.trim() : DEFAULT_PROD_CLOUD_ENDPOINT_URL);
    const prodToken = profile
      ? (profile.cloudAdminToken ?? "").trim()
      : isCurrentlyProd
        ? liveCfg.cloudAdminToken.trim()
        : "";
    const prodDevId = profile
      ? (profile.deviceId ?? "").trim()
      : isCurrentlyProd
        ? (liveCfg.deviceId ?? "").trim()
        : "";
    const prodRefresh = profile
      ? (profile.deviceRefreshToken ?? "").trim()
      : isCurrentlyProd
        ? (liveCfg.deviceRefreshToken ?? "").trim()
        : "";
    return {
      prodEndpointUrl,
      hasProdToken: Boolean(prodToken),
      hasProdDeviceRefreshToken: Boolean(prodDevId && prodRefresh),
      ...(prodDevId ? { prodDeviceId: prodDevId } : {}),
      prodEndpointLocked: liveCfg.prodEndpointLocked !== false,
    };
  };
  const buildStatePayload = (snap?: ReturnType<WorkstationAutopilotEngine["getSnapshot"]>) => ({
    ...(snap ?? engine.getSnapshot()),
    ...(taskQueueRef ? { queue: taskQueueRef.getSnapshot() } : {}),
    prodSwitchStatus: buildProdSwitchStatus(engine.getConfig()),
  });

  const engine = new WorkstationAutopilotEngine({
    adapter, egoDriver, cloud, forensics, browserSession,
    ...(opts.alertNotifier ? { alertNotifier: opts.alertNotifier } : {}),
    ...(opts.nowFn ? { nowFn: opts.nowFn } : {}),
    ...(resolvedDoudianOrigin ? { doudianOrigin: resolvedDoudianOrigin } : {}),
    usesBrowserForDispatch: true,
    initialDailySchedule: state.dailySchedule,
    initialDailySlotFailures: state.dailySlotFailures,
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
    onConfigPersist: (cfg) => {
      syncProdProfileFromLiveConfig(cfg, { preserveRotatedCreds: preserveProdProfileCredsInPersist });
      persistNow(cfg);
    },
    onCloudSettingsPersist: (cs) => patchState("cloudSettings", cs ? { ...cs } : undefined),
    onDailySchedulePersist: (s) => patchState("dailySchedule", { ...s }),
    onDailySlotFailuresPersist: (f) => patchState("dailySlotFailures", { ...f }),
    notifyDesktop: opts.transport ? undefined : sendMacDesktopNotification,
    onDeltaProbePersist: (s) => patchState("lastDeltaProbe", { ...s }),
    onProcessedCsvHashesPersist: (h) => patchState("processedCsvHashes", { ...h }),
    onExportCooldownsPersist: (c) => patchState("exportCooldownUntil", { ...c }),
    onPendingExportTasksPersist: (t) => patchState("pendingExportTasks", { ...t }),
    onPendingExportTaskMetaPersist: (m) => patchState("pendingExportTaskMeta", { ...m }),
    onStockCruiseStatePersist: (s) => {
      state.lastAutoStockCruiseAt = s.lastAutoStockCruiseAt;
      state.lastSyncedTargetStockBySku = { ...s.lastSyncedTargetStockBySku };
      syncActiveEnvSlot();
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
  for (const errInfo of pendingStateSaveErrors.splice(0)) {
    engine.recordPersistenceFailure("state_save", errInfo.statePath, errInfo.reason);
  }
  if (corruptBackupPath) {
    engine.recordStartupWarning("工作站状态文件损坏，已备份并重置", `原状态文件解析失败，已备份至 ${corruptBackupPath}；本次以安全默认（自动驾驶关闭）启动，请核查后重新开启。`);
  }
  if (restartStormCheck?.isRestartStorm) {
    engine.recordStartupWarning(
      "工作站短时重启风暴告警",
      `10 分钟内已连续启动 ${restartStormCheck.recentBootCount} 次（阈值 5 次），疑似崩溃循环，请立即排查日志与运行环境。`,
      { kind: "restart_storm", severity: "critical", entityKey: "restart_storm" },
    );
  }

  const resolvedQueuePath = opts.queuePath !== undefined ? opts.queuePath : resolvedStatePath ? `${resolvedStatePath}.queue.json` : null;
  const taskQueue = new WorkstationTaskQueue({
    queuePath: resolvedQueuePath,
    dispatchCheckpointPath: resolvedDispatchWalPath,
    getRiskPauseKind: () => engine.getSnapshot().riskPaused?.kind,
    isBusy: () => engine.isRunning() || Boolean(engine.getSnapshot().riskPaused) || engine.isManuallyStopped(),
    onChange: () => { wsHub.broadcastJson({ type: "workstation_state", data: buildStatePayload() }); },
    onCorrupt: ({ queuePath, reason }) => engine.recordPersistenceFailure("queue_corrupt", queuePath, reason),
    onPersistError: ({ queuePath, reason }) => engine.recordPersistenceFailure("queue_persist", queuePath, reason),
    onDeadLetter: (task) => engine.recordTaskDeadLetter(task),
    executor: async (task) => {
      const p = task.payload;
      switch (task.kind) {
        case "sync_orders":
          return engine.runOrdersAndStockCruise({ pullOnly: p.pullOnly === true });
        case "sync_stock":
          return engine.runSafeStockCruise({
            ...(typeof p.horizonDays === "number" ? { horizonDays: p.horizonDays } : {}),
            ...(isRecord(p.shareWeights) ? { shareWeights: p.shareWeights as Record<string, number> } : {}),
          });
        case "dispatch":
          return engine.executeDispatchWave(parseDispatchOptions(p, true));
        case "reconcile":
          return engine.reconcileParcelsAndBills();
        case "address_sync": {
          const parsed = parseWeaverAddressSyncAction(p);
          if (!parsed.ok) throw new Error(parsed.message);
          return engine.prepareWeaverAddressSync(parsed.action);
        }
        case "create_product": {
          const spec = (p.spec ?? p) as unknown as DoudianListingDraftSpec;
          if (!spec || typeof spec !== "object" || !Array.isArray(spec.skus)) {
            throw new Error("建品任务缺少合法的 spec 与 skus 数组");
          }
          const check = validateDoudianListingDraft(spec);
          if (!check.valid) throw new Error(check.errors.join("；"));
          return engine.createProductFromTemplate(spec);
        }
        default: {
          const _exhaustive: never = task.kind;
          throw new Error(`未知的工作站任务类型：${String(_exhaustive)}`);
        }
      }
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
    if (
      typeof body.cloudEndpointUrl === "string" &&
      liveBefore.prodEndpointLocked !== false &&
      inferEnvStageFromUrl(liveBefore.cloudEndpointUrl) === "prod" &&
      inferEnvStageFromUrl(body.cloudEndpointUrl) !== "prod" &&
      body.prodEndpointLocked !== false
    ) {
      return sendJson(res, 409, {
        ok: false,
        code: "PROD_ENDPOINT_LOCKED",
        message: "生产防劫持锁已开启，禁止测试页静默改写工作站网关；如需本地演练请使用环境切换功能显式切换",
      });
    }
    if (
      typeof body.cloudEndpointUrl === "string" &&
      body.cloudEndpointUrl.trim() !== "" &&
      liveBefore.cloudEndpointUrl.trim() !== "" &&
      inferEnvStageFromUrl(body.cloudEndpointUrl) !== inferEnvStageFromUrl(liveBefore.cloudEndpointUrl)
    ) {
      return sendJson(res, 409, {
        ok: false,
        code: "ENV_STAGE_SWITCH_REQUIRED",
        message: "跨环境阶段切换请通过 /api/workstation/switch-env 执行，以保障待跑队列、WAL 与运行时槽位隔离",
      });
    }
    if (typeof body.cloudAdminToken === "string") body.cloudAdminToken = body.cloudAdminToken.trim();
    if (typeof body.deviceId === "string") body.deviceId = body.deviceId.trim();
    if (typeof body.deviceRefreshToken === "string") body.deviceRefreshToken = body.deviceRefreshToken.trim();
    if (isBlockedProdCredentialWipe({ prodEndpointLocked: liveBefore.prodEndpointLocked, isProdEndpoint: inferEnvStageFromUrl(liveBefore.cloudEndpointUrl) === "prod", bodyProdEndpointLocked: body.prodEndpointLocked, allowCredentialClear: body.allowCredentialClear, liveAdminToken: liveBefore.cloudAdminToken, liveRefreshToken: liveBefore.deviceRefreshToken, bodyAdminToken: body.cloudAdminToken, bodyRefreshToken: body.deviceRefreshToken })) return sendJson(res, 409, { ok: false, code: "PROD_ENDPOINT_LOCKED", message: "生产防劫持锁已开启，禁止直接清空运行中工作站的正式云端凭证" });
    const preserveProdProfileCreds = body.cloudAdminToken === undefined && body.deviceRefreshToken === undefined && body.deviceId === undefined;
    let snap: ReturnType<WorkstationAutopilotEngine["updateConfig"]>;
    preserveProdProfileCredsInPersist = preserveProdProfileCreds;
    try {
      snap = engine.updateConfig(body as Partial<WorkstationConfig>);
    } finally {
      preserveProdProfileCredsInPersist = false;
    }
    const liveAfter = engine.getConfig();
    cloudEndpointUrl = liveAfter.cloudEndpointUrl.trim();
    cloudAdminToken = liveAfter.cloudAdminToken.trim();
    deviceId = (liveAfter.deviceId ?? "").trim();
    deviceRefreshToken = (liveAfter.deviceRefreshToken ?? "").trim();
    if (inferEnvStageFromUrl(cloudEndpointUrl) === "prod") {
      syncProdProfileFromLiveConfig(liveAfter, { preserveRotatedCreds: preserveProdProfileCreds });
      persistNow(liveAfter);
    }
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

  const swapEnvRuntimeSlot = (fromStage: EnvRuntimeSlotKey, toStage: EnvRuntimeSlotKey) => {
    if (fromStage === toStage) return;
    const outgoing = buildEnvRuntimeSlotFromSource({
      ...engine.exportEnvironmentRuntimeSlot(),
      ...(Object.keys(egoDriver.getSyncCursors()).length ? { syncCursors: egoDriver.getSyncCursors() } : {}),
    });
    if (Object.keys(outgoing).length > 0) state.envSlots[fromStage] = outgoing;
    else delete state.envSlots[fromStage];
    const incoming: PersistedEnvRuntimeSlot = state.envSlots[toStage] ?? {};
    egoDriver.setSyncCursors(incoming.syncCursors);
    engine.swapEnvironmentRuntimeSlot(incoming);
    applyEnvSlotToState(incoming);
  };

  type SwitchEnvStepRecord = { id: string; label: string; ok: boolean; durationMs: number };
  let switchEnvInFlight = false;

  const clearInvalidProdProfileCreds = () => {
    if (!state.prodProfile) return;
    state.prodProfile = {
      cloudEndpointUrl: state.prodProfile.cloudEndpointUrl,
      ...(state.prodProfile.deviceId ? { deviceId: state.prodProfile.deviceId } : {}),
      ...(typeof state.prodProfile.autopilotEnabled === "boolean" ? { autopilotEnabled: state.prodProfile.autopilotEnabled } : {}),
      ...(state.prodProfile.autopilotMode ? { autopilotMode: state.prodProfile.autopilotMode } : {}),
      updatedAt: Date.now(),
    };
    persistNow();
  };

  const probeSwitchCloud = async <T = unknown>(
    endpoint: string,
    token: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<{ ok: true; data: T } | { ok: false; isAuthRejection: boolean; message: string }> => {
    if (opts.cloudClient) {
      try {
        const data = await opts.cloudClient.invoke<T>(action, payload);
        return { ok: true, data };
      } catch (err) {
        const info = extractCloudErrorInfo(err);
        return {
          ok: false,
          isAuthRejection: isCloudAuthRejection(info.code, info.message),
          message: redactSensitiveText(info.message),
        };
      }
    }
    try {
      const json = await callCloudEndpointOnce<T>(endpoint, token, action, payload);
      if (json.ok) return { ok: true, data: json.data as T };
      const msg = typeof json.message === "string" && json.message.trim() ? json.message.trim() : "云端后台调用失败";
      return {
        ok: false,
        isAuthRejection: isCloudAuthRejection(json.code, msg),
        message: redactSensitiveText(msg),
      };
    } catch (err) {
      return {
        ok: false,
        isAuthRejection: false,
        message: redactSensitiveText(errMsg(err)),
      };
    }
  };

  const handleSwitchEnv: RouteHandler = async (req, res) => {
    const body = await readJsonBody(req);
    const target = body.target;
    if (target !== "prod" && target !== "local") {
      return badReq(res, `不支持的目标环境：${String(target ?? "(空)")}（仅支持 prod / local）`);
    }
    if (switchEnvInFlight) {
      return sendJson(res, 409, { ok: false, code: "SWITCH_ENV_IN_PROGRESS", message: "正在切换云端环境，请稍候完成后再试" });
    }
    const prevStage = engine.getCloudEnvStage();
    const rejectIfSwitchEnvBlocked = (): boolean => {
      const queueCounts = taskQueue.getSnapshot().counts;
      if (engine.isRunning() || queueCounts.running > 0) {
        sendJson(res, 409, { ok: false, code: "WORKSTATION_BUSY", message: "工作站正在执行任务，请等待当前任务完成后再切换云端环境" });
        return true;
      }
      if (target !== prevStage) {
        const pendingCrossEnvCount = queueCounts.queued + queueCounts.retrying + queueCounts.paused_auth + queueCounts.paused_captcha;
        if (pendingCrossEnvCount > 0) {
          sendJson(res, 409, {
            ok: false,
            code: "WORKSTATION_BUSY",
            message: `当前环境队列仍有 ${pendingCrossEnvCount} 条待处理任务，请先执行完或清空队列后再切换云端环境`,
          });
          return true;
        }
        if (resolvedDispatchWalPath) {
          let hasUnresolvedWal = false;
          try {
            hasUnresolvedWal = loadPendingDispatchCheckpoints(resolvedDispatchWalPath).length > 0;
          } catch {
            hasUnresolvedWal = true;
          }
          if (hasUnresolvedWal) {
            sendJson(res, 409, {
              ok: false,
              code: "DISPATCH_WAL_STUCK",
              message: "当前环境存在未核销的发件 WAL 检查点，请先在当前环境核实并解除后再切换云端环境",
            });
            return true;
          }
        }
      }
      return false;
    };
    if (rejectIfSwitchEnvBlocked()) return;
    switchEnvInFlight = true;
    try {
      if (target === "prod") {
        let targetEndpoint: string;
        if (typeof body.cloudEndpointUrl === "string" && body.cloudEndpointUrl.trim()) {
          const candidate = body.cloudEndpointUrl.trim();
          if (!isAllowedCloudEndpointUrl(candidate) || inferEnvStageFromUrl(candidate) !== "prod") {
            return badReq(res, `正式云端网关地址非法或非生产地址：${candidate}`);
          }
          targetEndpoint = candidate;
        } else {
          targetEndpoint = state.prodProfile?.cloudEndpointUrl || DEFAULT_PROD_CLOUD_ENDPOINT_URL;
        }

        const liveCfg = engine.getConfig();
        const trimStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");
        const candidateToken =
          trimStr(body.cloudAdminToken) ||
          (inferEnvStageFromUrl(liveCfg.cloudEndpointUrl) === "prod" ? liveCfg.cloudAdminToken.trim() : "") ||
          (state.prodProfile?.cloudAdminToken ?? "").trim();
        const candidateDeviceId =
          trimStr(body.deviceId) ||
          (state.prodProfile?.deviceId ?? "").trim() ||
          (liveCfg.deviceId ?? "").trim();
        const candidateRefreshToken =
          trimStr(body.deviceRefreshToken) ||
          (state.prodProfile?.deviceRefreshToken ?? "").trim() ||
          (liveCfg.deviceRefreshToken ?? "").trim();

        const steps: SwitchEnvStepRecord[] = [];
        const s1Start = Date.now();
        if (!candidateToken && !(candidateDeviceId && candidateRefreshToken)) {
          return sendJson(res, 401, {
            ok: false,
            code: "PROD_AUTH_REQUIRED",
            message: "正式云端尚未授权登录，请输入一次运营口令完成切换",
          });
        }

        let validToken = candidateToken;
        let validDeviceId = candidateDeviceId;
        let validRefreshToken = candidateRefreshToken;
        let needRefresh = !validToken;

        if (validToken) {
          const probe = await probeSwitchCloud(targetEndpoint, validToken, "admin.getSettingsSnapshot", {});
          if (!probe.ok) {
            if (probe.isAuthRejection) {
              needRefresh = true;
            } else {
              return sendJson(res, 502, {
                ok: false,
                code: "CLOUD_UNREACHABLE",
                message: `正式云端网关连接失败：${probe.message}`,
              });
            }
          }
        }

        if (needRefresh) {
          if (!(candidateDeviceId && candidateRefreshToken)) {
            return sendJson(res, 401, {
              ok: false,
              code: "PROD_AUTH_REQUIRED",
              message: "正式云端登录凭证已过期，请输入一次运营口令完成切换",
            });
          }
          const refreshed = await runSharedRefreshSession({
            endpoint: targetEndpoint,
            deviceId: candidateDeviceId,
            refreshToken: candidateRefreshToken,
            invokeRefresh: async () => {
              const r = await probeSwitchCloud<{ token?: string; refreshToken?: string; deviceId?: string }>(
                targetEndpoint,
                "",
                "admin.refreshSession",
                { deviceId: candidateDeviceId, refreshToken: candidateRefreshToken },
              );
              if (!r.ok) return r;
              const nextToken = typeof r.data?.token === "string" ? r.data.token.trim() : "";
              if (!nextToken) {
                return {
                  ok: false,
                  isAuthRejection: true,
                  message: "30 天免密设备凭证已过期或已吊销，请输入一次运营口令重新授权",
                };
              }
              const nextRefresh =
                typeof r.data?.refreshToken === "string" && r.data.refreshToken.trim()
                  ? r.data.refreshToken.trim()
                  : candidateRefreshToken;
              const nextDevId =
                typeof r.data?.deviceId === "string" && r.data.deviceId.trim()
                  ? r.data.deviceId.trim()
                  : candidateDeviceId;
              return { ok: true, token: nextToken, refreshToken: nextRefresh, deviceId: nextDevId };
            },
          });
          if (!refreshed.ok) {
            if (refreshed.isAuthRejection) {
              clearInvalidProdProfileCreds();
              return sendJson(res, 401, {
                ok: false,
                code: "PROD_AUTH_REQUIRED",
                message: "30 天免密设备凭证已过期或已吊销，请输入一次运营口令重新授权",
              });
            }
            return sendJson(res, 502, {
              ok: false,
              code: "CLOUD_UNREACHABLE",
              message: `正式云端免密续期请求失败：${refreshed.message}`,
            });
          }
          validToken = refreshed.token;
          validDeviceId = refreshed.deviceId;
          validRefreshToken = refreshed.refreshToken;
          state.prodProfile = buildProdProfile({
            cloudEndpointUrl: targetEndpoint,
            cloudAdminToken: validToken,
            deviceId: validDeviceId,
            deviceRefreshToken: validRefreshToken,
            autopilotEnabled: state.prodProfile?.autopilotEnabled,
            autopilotMode: state.prodProfile?.autopilotMode,
          });
          if (inferEnvStageFromUrl(engine.getConfig().cloudEndpointUrl) === "prod") {
            cloudAdminToken = validToken;
            deviceId = validDeviceId;
            deviceRefreshToken = validRefreshToken;
            engine.applyRefreshedCloudToken({
              cloudAdminToken: validToken,
              deviceId: validDeviceId,
              deviceRefreshToken: validRefreshToken,
            });
          }
          persistNow();

          const verifyProbe = await probeSwitchCloud(targetEndpoint, validToken, "admin.getSettingsSnapshot", {});
          if (!verifyProbe.ok) {
            if (verifyProbe.isAuthRejection) {
              clearInvalidProdProfileCreds();
              return sendJson(res, 401, {
                ok: false,
                code: "PROD_AUTH_REQUIRED",
                message: "30 天免密设备凭证已过期或已吊销，请输入一次运营口令重新授权",
              });
            }
            return sendJson(res, 502, {
              ok: false,
              code: "CLOUD_UNREACHABLE",
              message: `正式云端网关校验失败：${verifyProbe.message}`,
            });
          }
        }
        steps.push({ id: "auth_verify", label: "核验正式云端凭证", ok: true, durationMs: Date.now() - s1Start });

        const s2Start = Date.now();
        await httpCloudClient?.waitForIdle(2_000);
        if (rejectIfSwitchEnvBlocked()) return;
        const isFreshProdBind = prevStage !== "prod" && !state.prodProfile;
        const desiredAutopilot: boolean | undefined = typeof body.autopilotEnabled === "boolean" ? body.autopilotEnabled
          : body.ensureAutopilot === true ? true
            : typeof state.prodProfile?.autopilotEnabled === "boolean" ? state.prodProfile.autopilotEnabled
              : isFreshProdBind ? true : undefined;
        const desiredMode = isFreshProdBind && !body.autopilotMode ? ("full_auto" as const) : undefined;
        if (desiredAutopilot === true) engine.clearManualStop();
        cloudEndpointUrl = targetEndpoint; cloudAdminToken = validToken; deviceId = validDeviceId; deviceRefreshToken = validRefreshToken;
        engine.updateConfig({
          cloudEndpointUrl: targetEndpoint, cloudAdminToken: validToken, deviceId: validDeviceId, deviceRefreshToken: validRefreshToken,
          prodEndpointLocked: body.lockProdEndpoint !== false,
          ...(typeof desiredAutopilot === "boolean" ? { autopilotEnabled: desiredAutopilot } : {}),
          ...(desiredMode ? { autopilotMode: desiredMode } : {}),
        }, { deferSideEffects: true });
        const liveAfterBind = engine.getConfig();
        state.prodProfile = buildProdProfile({
          cloudEndpointUrl: targetEndpoint,
          cloudAdminToken: validToken,
          deviceId: validDeviceId,
          deviceRefreshToken: validRefreshToken,
          autopilotEnabled: liveAfterBind.autopilotEnabled,
          autopilotMode: liveAfterBind.autopilotMode,
        });
        swapEnvRuntimeSlot(prevStage, "prod");
        if (prevStage !== "prod" && resolvedDispatchWalPath) {
          try {
            clearSubmittedAuditCheckpoints(resolvedDispatchWalPath);
          } catch {}
        }
        persistNow();
        steps.push({ id: "bind_and_lock", label: "绑定正式网关并开启防劫持锁", ok: true, durationMs: Date.now() - s2Start });

        const s3Start = Date.now();
        const purged = engine.resetEnvironmentTransientState("prod", { fromStage: prevStage, deferScheduleWake: true });
        steps.push({ id: "purge_transient_errors", label: "清理瞬态故障与当日槽位锁", ok: true, durationMs: Date.now() - s3Start });

        const s4Start = Date.now();
        let syncedCloudSettings: unknown;
        try { syncedCloudSettings = await engine.syncCloudSettings(); } catch {}
        engine.finalizeEnvironmentSwitch({ skipHeartbeat: true });
        if (prevStage === "prod" && taskQueue.getSnapshot().breakerState === "paused_auth" && !engine.getSnapshot().riskPaused) {
          taskQueue.resume(undefined, { includeDeadLetter: false });
          void taskQueue.drain().catch(() => {});
        }
        const heartbeatOk = await engine.sendCloudHeartbeat();
        await syncLocalWebhookToCloudIfMissing(syncedCloudSettings);
        steps.push({ id: "cloud_heartbeat", label: "同步云端设置并上报心跳", ok: heartbeatOk, durationMs: Date.now() - s4Start });

        const s5Start = Date.now();
        let selfCheck: Awaited<ReturnType<WorkstationAutopilotEngine["runSelfCheck"]>> | undefined;
        if (body.runSelfCheck !== false && !engine.isRunning()) {
          selfCheck = await engine.runSelfCheck({
            mode: "light",
            force: true,
            queueSnapshot: taskQueue.getSnapshot(),
            healedNotes: ["已一键切回正式云端并开启生产防劫持锁"],
          });
          steps.push({ id: "light_self_check", label: "轻量自检", ok: selfCheck.status !== "red", durationMs: Date.now() - s5Start });
        } else {
          steps.push({ id: "light_self_check", label: "轻量自检（已跳过）", ok: true, durationMs: 0 });
        }

        return sendJson(res, 200, {
          ok: true,
          data: {
            target: "prod",
            cloudEndpointUrl: targetEndpoint,
            cloudAdminToken: validToken,
            purged,
            heartbeatOk,
            selfCheck: selfCheck ?? engine.getLastSelfCheck() ?? null,
            steps,
            snapshot: buildStatePayload(),
          },
        });
      }

      const localUrl = typeof body.cloudEndpointUrl === "string" ? body.cloudEndpointUrl.trim() : "";
      if (!localUrl || !isLoopbackHttpUrl(localUrl) || !isAllowedCloudEndpointUrl(localUrl)) {
        return badReq(res, "切换到本地演练环境必须提供合法的本机回环地址（如 http://127.0.0.1:3880/wxtz-api）");
      }
      const steps: SwitchEnvStepRecord[] = [];
      const s1Start = Date.now();
      await httpCloudClient?.waitForIdle(2_000);
      if (rejectIfSwitchEnvBlocked()) return;
      const liveBefore = engine.getConfig();
      if (inferEnvStageFromUrl(liveBefore.cloudEndpointUrl) === "prod") {
        syncProdProfileFromLiveConfig(liveBefore);
      }
      const pauseLiveAutopilot = isLiveDoudianTarget && liveBefore.autopilotEnabled && body.keepAutopilot !== true;
      const localToken = typeof body.cloudAdminToken === "string" ? body.cloudAdminToken.trim() : "";
      cloudEndpointUrl = localUrl;
      cloudAdminToken = localToken;
      deviceId = "";
      deviceRefreshToken = "";
      engine.updateConfig({
        cloudEndpointUrl: localUrl,
        cloudAdminToken: localToken,
        deviceId: "",
        deviceRefreshToken: "",
        ...(pauseLiveAutopilot ? { autopilotEnabled: false } : {}),
      }, { deferSideEffects: true });
      swapEnvRuntimeSlot(prevStage, "local");
      if (prevStage !== "local" && resolvedDispatchWalPath) {
        try {
          clearSubmittedAuditCheckpoints(resolvedDispatchWalPath);
        } catch {}
      }
      persistNow();
      steps.push({ id: "bind_local", label: "切换至本地演练网关（保留正式凭证）", ok: true, durationMs: Date.now() - s1Start });

      const s2Start = Date.now();
      const purged = engine.resetEnvironmentTransientState("local", { fromStage: prevStage, deferScheduleWake: true });
      engine.finalizeEnvironmentSwitch();
      steps.push({ id: "purge_transient_errors", label: "清理瞬态故障与当日槽位锁", ok: true, durationMs: Date.now() - s2Start });

      let selfCheck: Awaited<ReturnType<WorkstationAutopilotEngine["runSelfCheck"]>> | undefined;
      if (body.runSelfCheck === true && !engine.isRunning()) {
        const s3Start = Date.now();
        selfCheck = await engine.runSelfCheck({
          mode: "light",
          force: true,
          queueSnapshot: taskQueue.getSnapshot(),
          healedNotes: ["已切换至本地演练环境（正式凭证已保留）"],
        });
        steps.push({ id: "light_self_check", label: "轻量自检", ok: selfCheck.status !== "red", durationMs: Date.now() - s3Start });
      }

      return sendJson(res, 200, {
        ok: true,
        data: {
          target: "local",
          cloudEndpointUrl: localUrl,
          purged,
          ...(selfCheck ? { selfCheck } : {}),
          steps,
          snapshot: buildStatePayload(),
        },
      });
    } finally {
      switchEnvInFlight = false;
    }
  };

  const routes: Record<string, RouteHandler> = {
    "GET /api/workstation/status": (_req, res) => okJson(res, buildStatePayload(), { service: "wxtz-workstation", wsClients: wsHub.clientCount, openApiConfigured: Boolean(openApiDriver) }),
    "POST /api/workstation/config": handleConfig,
    "POST /api/config": handleConfig,
    "POST /api/workstation/switch-env": handleSwitchEnv,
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
      const isProdLocked = liveCfg.prodEndpointLocked !== false && inferEnvStageFromUrl(liveCfg.cloudEndpointUrl) === "prod";
      const rawCandidateUrl = typeof body.cloudEndpointUrl === "string" ? body.cloudEndpointUrl.trim() : "";
      const ignoreNonProdHijack = Boolean(isProdLocked && rawCandidateUrl && inferEnvStageFromUrl(rawCandidateUrl) !== "prod");
      if (!ignoreNonProdHijack) {
        if (rawCandidateUrl && rawCandidateUrl !== liveCfg.cloudEndpointUrl.trim()) {
          if (!isAllowedCloudEndpointUrl(rawCandidateUrl)) return badReq(res, `云端网关地址不在受信任白名单内：${rawCandidateUrl}`);
          if (
            liveCfg.cloudEndpointUrl.trim() !== "" &&
            inferEnvStageFromUrl(rawCandidateUrl) !== inferEnvStageFromUrl(liveCfg.cloudEndpointUrl)
          ) {
            return sendJson(res, 409, {
              ok: false,
              code: "ENV_STAGE_SWITCH_REQUIRED",
              message: "自检接口禁止直接跨环境阶段切换云端网关，请使用 /api/workstation/switch-env",
            });
          }
          patch.cloudEndpointUrl = rawCandidateUrl; healedNotes.push("已自动更新云端网关地址");
        }
        if (typeof body.cloudAdminToken === "string" && body.cloudAdminToken.trim() && body.cloudAdminToken.trim() !== liveCfg.cloudAdminToken.trim()) {
          patch.cloudAdminToken = body.cloudAdminToken.trim(); healedNotes.push("已自动刷新云端管理员凭证");
        }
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
      const body = await readJsonBody(req);
      const weaverId = typeof body.weaverId === "string" ? body.weaverId.trim() : "";
      const checkpointKey = typeof body.checkpointKey === "string" ? body.checkpointKey.trim() : "";
      const orderIds = Array.isArray(body.orderIds)
        ? body.orderIds.map((x) => String(x ?? "").trim()).filter(Boolean)
        : [];
      if (!weaverId) return badReq(res, "解除发件 WAL 卡单缺少必填字段 weaverId");
      if (weaverId !== "wal_corrupt" && !checkpointKey && orderIds.length === 0) {
        return badReq(res, "解除发件 WAL 卡单必须指定 checkpointKey 或 orderIds，禁止按织女 ID 全量解除");
      }
      if (engine.isRunning()) {
        return sendJson(res, 409, { ok: false, code: "WORKSTATION_BUSY", message: "工作站正在执行发件或对账任务，请等待当前任务结束后再解除锁定" });
      }
      let removed: boolean;
      try {
        removed = removeDispatchCheckpoint(
          resolvedDispatchWalPath,
          weaverId,
          weaverId === "wal_corrupt" ? undefined : (checkpointKey ? { checkpointKey } : { orderIds }),
        );
      } catch (err) {
        if (errMsg(err).includes("AMBIGUOUS_WAL_CHECKPOINT")) {
          return sendJson(res, 409, { ok: false, code: "AMBIGUOUS_WAL_CHECKPOINT", message: errMsg(err) });
        }
        throw err;
      }
      (engine.resolveDispatchWalStuck as (w: string, r?: boolean, o?: { checkpointKey?: string; orderIds?: readonly string[] }) => unknown)(
        weaverId,
        removed,
        {
          ...(checkpointKey ? { checkpointKey } : {}),
          ...(orderIds.length > 0 ? { orderIds } : {}),
        },
      );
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
  server.timeout = 0;
  server.requestTimeout = 45 * 60_000;
  server.headersTimeout = 60_000;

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
    server, engine, wsHub, adapter, egoDriver, taskQueue, forensics, workstationToken, start,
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
  const { server, engine, taskQueue, wsHub, start, waitForCloudIdle, closeTransport } = createWorkstationServer({
    port, host,
    deferAutostart: true,
    ...(cliStatePath ? { statePath: cliStatePath } : {}),
    ...(env.WXTZ_QUEUE_PATH?.trim() ? { queuePath: env.WXTZ_QUEUE_PATH.trim() } : {}),
    ...(env.WXTZ_DISPATCH_WAL_PATH?.trim() ? { dispatchCheckpointPath: env.WXTZ_DISPATCH_WAL_PATH.trim() } : {}),
    ...(env.WXTZ_OVERRIDE_PATH?.trim() ? { overridePath: env.WXTZ_OVERRIDE_PATH.trim() } : {}),
    ...(env.WXTZ_HOT_FOLDER_DIR?.trim() ? { initialConfig: { csvHotFolderDir: env.WXTZ_HOT_FOLDER_DIR.trim() } } : {}),
  });
  attachCliLifecycleGuards({ env, server, engine, taskQueue, wsHub, waitForCloudIdle, closeTransport, releaseInstanceLock });
  server.listen(port, host, () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    start();
    console.log(`[wxtz-workstation] READY http://${host}:${actualPort} (ws://${host}:${actualPort})`);
  });
}

import type http from "node:http";
import {
  inferEnvStageFromUrl,
  isAllowedExternalEndpointUrl,
  normalizeDoudianShopId,
  resolveDoudianShopRole,
  validateDoudianListingDraft,
  type DoudianExportReportKind,
  type DoudianListingDraftSpec,
  type StockSyncTarget,
  type WeaverAddressSyncAction,
} from "@wxtz/shared";
import type { WorkstationAutopilotEngine, WorkstationConfig } from "../autopilotEngine.ts";
import type { WorkstationCloudClient } from "../drivers/egoCdpDriver.ts";
import { isLoopbackHttpUrl, redactSensitiveText, type RiskForensicsStore } from "../ego/riskForensics.ts";
import { isBlockedProdCredentialWipe } from "../engine/livenessGuard.ts";
import { errMsg, isRecord } from "../fsUtils.ts";
import {
  DEFAULT_PROD_CLOUD_ENDPOINT_URL,
  PERSISTED_STRING_CONFIG_KEYS,
  clearSubmittedAuditCheckpoints,
  loadPendingDispatchCheckpoints,
  removeDispatchCheckpoint,
  type EnvRuntimeSlotKey,
  type PersistedProdCloudProfile,
} from "../stateStore.ts";
import type { WorkstationTaskKind, WorkstationTaskQueue } from "../taskQueue.ts";
import type { WorkstationDispatchWaveOptions } from "../writers/dispatchWriter.ts";
import type { MinimalWsHub } from "../wsServer.ts";
import { generateProductImportXlsx, generateStockUpdateXlsx } from "../xlsxFallback.ts";
import {
  isAllowedCloudEndpointUrl,
  probeSwitchCloud,
  type RunSharedRefreshSessionFn,
} from "./cloudHttpClient.ts";
import { buildProdProfile, buildStagingProfile, type PersistedStagingCloudProfile } from "./stateMigrationAndLock.ts";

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
const KNOWN_CONFIG_KEYS = new Set<string>([
  "channelDriver", "autopilotMode", "syncMode",
  ...BOOL_CONFIG_KEYS, ...TIME_CST_CONFIG_KEYS, ...POS_INT_CONFIG_KEYS, ...PERSISTED_STRING_CONFIG_KEYS,
]);

export type RouteHandler = (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<void> | void;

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

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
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

export function parseDispatchOptions(p: Record<string, unknown>, includeReconcile = false): WorkstationDispatchWaveOptions {
  const weaverIds = Array.isArray(p.weaverIds)
    ? p.weaverIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : undefined;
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

export function parseWeaverAddressSyncAction(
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

export interface WorkstationHttpRoutesDeps {
  engine: WorkstationAutopilotEngine;
  taskQueue: WorkstationTaskQueue;
  wsHub: MinimalWsHub;
  forensics: RiskForensicsStore;
  cloud: WorkstationCloudClient;
  httpCloudClient?: { waitForIdle(timeoutMs?: number): Promise<void> };
  optsCloudClient?: WorkstationCloudClient;
  workstationToken: string;
  isLiveDoudianTarget: boolean;
  hasOpenApiDriver: boolean;
  resolvedDispatchWalPath: string | null;
  resolvedIncidentsDir: string | null;
  defaultMorningDispatchTimeCst: string;
  defaultDispatchTimeCst: string;
  getLiveCreds: () => {
    cloudEndpointUrl: string;
    cloudAdminToken: string;
    deviceId: string;
    deviceRefreshToken: string;
  };
  setLiveCreds: (next: {
    cloudEndpointUrl?: string;
    cloudAdminToken?: string;
    deviceId?: string;
    deviceRefreshToken?: string;
  }) => void;
  getProdProfile: () => PersistedProdCloudProfile | undefined;
  setProdProfile: (profile: PersistedProdCloudProfile | undefined) => void;
  clearInvalidProdProfileCreds: () => void;
  syncProdProfileFromLiveConfig: (
    cfg: {
      cloudEndpointUrl: string;
      cloudAdminToken?: string;
      deviceId?: string;
      deviceRefreshToken?: string;
      autopilotEnabled?: boolean;
      autopilotMode?: WorkstationConfig["autopilotMode"];
    },
    syncOpts?: { preserveRotatedCreds?: boolean },
  ) => void;
  getStagingProfile: () => PersistedStagingCloudProfile | undefined;
  setStagingProfile: (profile: PersistedStagingCloudProfile | undefined) => void;
  clearInvalidStagingProfileCreds: () => void;
  syncStagingProfileFromLiveConfig: (
    cfg: {
      cloudEndpointUrl: string;
      cloudAdminToken?: string;
      deviceId?: string;
      deviceRefreshToken?: string;
      autopilotEnabled?: boolean;
      autopilotMode?: WorkstationConfig["autopilotMode"];
    },
    syncOpts?: { preserveRotatedCreds?: boolean },
  ) => void;
  getKnownStagingUrls: () => readonly string[];
  setPreserveProdProfileCreds: (val: boolean) => void;
  swapEnvRuntimeSlot: (fromStage: EnvRuntimeSlotKey, toStage: EnvRuntimeSlotKey) => void;
  persistNow: (cfgOverride?: WorkstationConfig) => boolean;
  buildStatePayload: () => Record<string, unknown>;
  runSharedRefreshSession: RunSharedRefreshSessionFn;
  syncLocalWebhookToCloudIfMissing: (prefetchedSettings?: unknown) => Promise<void>;
}

function logDrainError(err: unknown): void {
  console.warn("[workstation] taskQueue.drain failed:", errMsg(err));
}

export function countCrossScopeBlockingTasks(
  counts: ReturnType<WorkstationTaskQueue["getSnapshot"]>["counts"],
): number {
  return counts.queued + counts.retrying + counts.paused_auth + counts.paused_captcha + counts.dead_letter;
}

export function createWorkstationRoutes(deps: WorkstationHttpRoutesDeps): Record<string, RouteHandler> {
  const { engine, taskQueue, wsHub, forensics, cloud } = deps;
  const inferStage = (rawUrl: string) => {
    const stagingUrls = deps.getKnownStagingUrls();
    return inferEnvStageFromUrl(rawUrl, stagingUrls.length > 0 ? { stagingUrls } : undefined);
  };
  const isAllowedEndpoint = (rawUrl: string) => {
    if (isAllowedCloudEndpointUrl(rawUrl)) return true;
    return deps.getKnownStagingUrls().includes(rawUrl.trim()) && isAllowedExternalEndpointUrl(rawUrl);
  };
  const okJson = (res: http.ServerResponse, data: unknown, extra?: Record<string, unknown>) =>
    sendJson(res, 200, { ok: true, ...extra, data });
  const badReq = (res: http.ServerResponse, message: string, code = "VALIDATION_ERROR") =>
    sendJson(res, 400, { ok: false, code, message });
  const errJson = (res: http.ServerResponse, status: number, code: string, message: string) =>
    sendJson(res, status, { ok: false, code, message });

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
    const effMorning = (typeof body.morningDispatchTimeCst === "string" ? body.morningDispatchTimeCst : liveBefore.morningDispatchTimeCst) ?? deps.defaultMorningDispatchTimeCst;
    const effMain = (typeof body.dispatchTimeCst === "string" ? body.dispatchTimeCst : liveBefore.dispatchTimeCst) ?? deps.defaultDispatchTimeCst;
    if (effMorning >= effMain) {
      return badReq(res, `早班发件时间（${effMorning}）必须早于主发件时间（${effMain}）`);
    }
    if (typeof body.cloudEndpointUrl === "string") {
      const candidate = body.cloudEndpointUrl.trim();
      if (candidate && !isAllowedEndpoint(candidate)) return badReq(res, `云端网关地址不在受信任白名单内：${candidate}`);
      body.cloudEndpointUrl = candidate;
    }
    if (
      typeof body.cloudEndpointUrl === "string" &&
      liveBefore.prodEndpointLocked !== false &&
      inferStage(liveBefore.cloudEndpointUrl) === "prod" &&
      inferStage(body.cloudEndpointUrl) !== "prod" &&
      body.prodEndpointLocked !== false
    ) {
      return errJson(res, 409, "PROD_ENDPOINT_LOCKED", "生产防劫持锁已开启，禁止测试页静默改写工作站网关；如需本地演练请使用环境切换功能显式切换");
    }
    if (
      typeof body.cloudEndpointUrl === "string" &&
      body.cloudEndpointUrl.trim() !== "" &&
      liveBefore.cloudEndpointUrl.trim() !== "" &&
      inferStage(body.cloudEndpointUrl) !== inferStage(liveBefore.cloudEndpointUrl)
    ) {
      return errJson(res, 409, "ENV_STAGE_SWITCH_REQUIRED", "跨环境阶段切换请通过 /api/workstation/switch-env 执行，以保障待跑队列、WAL 与运行时槽位隔离");
    }
    if (typeof body.cloudAdminToken === "string") body.cloudAdminToken = body.cloudAdminToken.trim();
    if (typeof body.deviceId === "string") body.deviceId = body.deviceId.trim();
    if (typeof body.deviceRefreshToken === "string") body.deviceRefreshToken = body.deviceRefreshToken.trim();
    if (isBlockedProdCredentialWipe({
      prodEndpointLocked: liveBefore.prodEndpointLocked,
      isProdEndpoint: inferStage(liveBefore.cloudEndpointUrl) === "prod",
      bodyProdEndpointLocked: body.prodEndpointLocked,
      allowCredentialClear: body.allowCredentialClear,
      liveAdminToken: liveBefore.cloudAdminToken,
      liveRefreshToken: liveBefore.deviceRefreshToken,
      bodyAdminToken: body.cloudAdminToken,
      bodyRefreshToken: body.deviceRefreshToken,
    })) {
      return errJson(res, 409, "PROD_ENDPOINT_LOCKED", "生产防劫持锁已开启，禁止直接清空运行中工作站的正式云端凭证");
    }
    const shopChanged =
      typeof body.doudianShopId === "string" &&
      body.doudianShopId.trim() !== "" &&
      normalizeDoudianShopId(body.doudianShopId) !== normalizeDoudianShopId(liveBefore.doudianShopId);
    if (shopChanged) {
      const effectiveEndpoint = typeof body.cloudEndpointUrl === "string" && body.cloudEndpointUrl.trim()
        ? body.cloudEndpointUrl.trim()
        : liveBefore.cloudEndpointUrl.trim();
      if (inferStage(effectiveEndpoint) === "prod" && resolveDoudianShopRole(String(body.doudianShopId), engine.getShopProfiles()) === "test_shop") {
        return errJson(res, 409, "SHOP_MISMATCH", `当前连接线上正式库（prod），严禁切换至测试备店 ${String(body.doudianShopId).trim()}（role=test_shop）`);
      }
      if (switchEnvInFlight) {
        return errJson(res, 409, "SWITCH_ENV_IN_PROGRESS", "正在切换云端环境，请稍候完成后再切换抖店店铺");
      }
      const queueCounts = taskQueue.getSnapshot().counts;
      if (engine.isRunning() || queueCounts.running > 0) {
        return errJson(res, 409, "WORKSTATION_BUSY", "工作站正在执行任务，请等待当前任务完成后再切换抖店店铺");
      }
      const pendingCrossShopCount = countCrossScopeBlockingTasks(queueCounts);
      if (pendingCrossShopCount > 0) {
        return errJson(res, 409, "WORKSTATION_BUSY", `当前店铺队列仍有 ${pendingCrossShopCount} 条未清空任务（含待处理/暂停/死信），请先执行完或清空队列后再切换抖店店铺`);
      }
      if (deps.resolvedDispatchWalPath) {
        let hasUnresolvedWal = false;
        try {
          hasUnresolvedWal = loadPendingDispatchCheckpoints(deps.resolvedDispatchWalPath).length > 0;
        } catch (err) {
          console.warn("[workstation] loadPendingDispatchCheckpoints failed during shop switch:", errMsg(err));
          hasUnresolvedWal = true;
        }
        if (hasUnresolvedWal) {
          return errJson(res, 409, "DISPATCH_WAL_STUCK", "当前店铺存在未核销、损坏或不可读的发件 WAL 检查点，请先在原店铺查证恢复后再切换店铺");
        }
      }
    }
    const preserveProdProfileCreds = body.cloudAdminToken === undefined && body.deviceRefreshToken === undefined && body.deviceId === undefined;
    let snap: ReturnType<WorkstationAutopilotEngine["updateConfig"]>;
    deps.setPreserveProdProfileCreds(preserveProdProfileCreds);
    try {
      snap = engine.updateConfig(body as Partial<WorkstationConfig>);
    } finally {
      deps.setPreserveProdProfileCreds(false);
    }
    if (shopChanged) {
      clearAuditCheckpointsSafe(`shop:${normalizeDoudianShopId(String(body.doudianShopId))}`);
    }
    const liveAfter = engine.getConfig();
    const nextEndpoint = liveAfter.cloudEndpointUrl.trim();
    deps.setLiveCreds({
      cloudEndpointUrl: nextEndpoint,
      cloudAdminToken: liveAfter.cloudAdminToken.trim(),
      deviceId: (liveAfter.deviceId ?? "").trim(),
      deviceRefreshToken: (liveAfter.deviceRefreshToken ?? "").trim(),
    });
    const nextStage = inferStage(nextEndpoint);
    if (nextStage === "prod") {
      deps.syncProdProfileFromLiveConfig(liveAfter, { preserveRotatedCreds: preserveProdProfileCreds });
      deps.persistNow(liveAfter);
    } else if (nextStage === "staging") {
      deps.syncStagingProfileFromLiveConfig(liveAfter, { preserveRotatedCreds: preserveProdProfileCreds });
      deps.persistNow(liveAfter);
    }
    if (body.autopilotEnabled === true) {
      const qBreaker = taskQueue.getSnapshot().breakerState;
      if (qBreaker === "paused_manual" || ((qBreaker === "paused_auth" || qBreaker === "paused_captcha") && !engine.getSnapshot().riskPaused)) {
        taskQueue.resume(undefined, { includeDeadLetter: false });
        void taskQueue.drain().catch(logDrainError);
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
      await deps.syncLocalWebhookToCloudIfMissing(syncedCloudSettings);
    }
    sendJson(res, 200, { ok: true, data: snap, ...(syncWarning ? { syncWarning } : {}) });
  };

  const resumeQueueIfRecoveredFromRisk = () => {
    if (engine.getSnapshot().riskPaused || engine.isManuallyStopped()) return;
    const breaker = taskQueue.getSnapshot().breakerState;
    if (breaker === "paused_auth" || breaker === "paused_captcha") taskQueue.resume(undefined, { includeDeadLetter: false });
    void taskQueue.drain().catch(logDrainError);
  };
  const handleRiskResume: RouteHandler = (_req, res) => {
    engine.clearRiskPause();
    resumeQueueIfRecoveredFromRisk();
    okJson(res, deps.buildStatePayload());
  };
  const handleRiskProbe: RouteHandler = async (req, res) => {
    const body = await readJsonBody(req);
    const probeRes = await engine.probeRiskRecovery({ humanConfirmed: Boolean(body.humanConfirmed) });
    resumeQueueIfRecoveredFromRisk();
    okJson(res, { ...probeRes, snapshot: deps.buildStatePayload() });
  };
  const handleExportTrigger: RouteHandler = async (req, res) => {
    const body = await readJsonBody(req);
    const rawKind = String(body.reportKind ?? "").trim();
    if (!VALID_EXPORT_KINDS.includes(rawKind as DoudianExportReportKind)) return badReq(res, `不支持的导出报表类型：${rawKind || "(空)"}`);
    const days = typeof body.lookbackDays === "number" && Number.isFinite(body.lookbackDays) ? body.lookbackDays : undefined;
    okJson(res, await engine.triggerExportAndIngest(rawKind as DoudianExportReportKind, days));
  };
  const handleHotFolderScan: RouteHandler = async (_req, res) => okJson(res, await engine.scanCsvHotFolder());
  const handleFrontierStatus: RouteHandler = (_req, res) =>
    okJson(res, engine.getSnapshot().frontierStatus ?? { installed: false, wsReadyState: null, recentEvents: [] });
  const handleDeltaProbe: RouteHandler = async (_req, res) => okJson(res, await engine.runDeltaProbe());
  const drainResp = async (res: http.ServerResponse, base: Record<string, unknown>, awaitDrain: boolean) => {
    const drainSummary = awaitDrain ? await taskQueue.drain() : undefined;
    if (!awaitDrain) void taskQueue.drain().catch(logDrainError);
    okJson(res, { ...base, ...(drainSummary ? { drainSummary } : {}), queue: taskQueue.getSnapshot() });
  };

  type SwitchEnvStepRecord = { id: string; label: string; ok: boolean; durationMs: number };
  let switchEnvInFlight = false;

  const clearAuditCheckpointsSafe = (targetLabel: string) => {
    if (!deps.resolvedDispatchWalPath) return;
    try {
      clearSubmittedAuditCheckpoints(deps.resolvedDispatchWalPath);
    } catch (err) {
      console.warn(`[workstation] clearSubmittedAuditCheckpoints failed switching to ${targetLabel}:`, errMsg(err));
    }
  };

  const handleSwitchEnv: RouteHandler = async (req, res) => {
    const body = await readJsonBody(req);
    const target = body.target;
    if (target !== "prod" && target !== "staging" && target !== "local") {
      return badReq(res, `不支持的目标环境：${String(target ?? "(空)")}（仅支持 prod / staging / local）`);
    }
    if (switchEnvInFlight) return errJson(res, 409, "SWITCH_ENV_IN_PROGRESS", "正在切换云端环境，请稍候完成后再试");
    const prevStage = engine.getCloudEnvStage();
    const rejectIfSwitchEnvBlocked = (): boolean => {
      const queueCounts = taskQueue.getSnapshot().counts;
      if (engine.isRunning() || queueCounts.running > 0) {
        errJson(res, 409, "WORKSTATION_BUSY", "工作站正在执行任务，请等待当前任务完成后再切换云端环境");
        return true;
      }
      if (target !== prevStage) {
        const pendingCrossEnvCount = countCrossScopeBlockingTasks(queueCounts);
        if (pendingCrossEnvCount > 0) {
          errJson(res, 409, "WORKSTATION_BUSY", `当前环境队列仍有 ${pendingCrossEnvCount} 条未清空任务（含待处理/暂停/死信），请先执行完或清空队列后再切换云端环境`);
          return true;
        }
        if (deps.resolvedDispatchWalPath) {
          let hasUnresolvedWal = false;
          try {
            hasUnresolvedWal = loadPendingDispatchCheckpoints(deps.resolvedDispatchWalPath).length > 0;
          } catch (err) {
            console.warn("[workstation] loadPendingDispatchCheckpoints failed during switch-env:", errMsg(err));
            hasUnresolvedWal = true;
          }
          if (hasUnresolvedWal) {
            errJson(res, 409, "DISPATCH_WAL_STUCK", "当前环境存在未核销的发件 WAL 检查点，请先在当前环境核实并解除后再切换云端环境");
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
        let explicitAutopilotMode: WorkstationConfig["autopilotMode"] | undefined;
        if (body.autopilotMode !== undefined) {
          if (typeof body.autopilotMode !== "string") {
            return badReq(res, `不支持的自动驾驶档位：${String(body.autopilotMode)}`);
          }
          const trimmedMode = body.autopilotMode.trim();
          if (trimmedMode !== "") {
            if (!VALID_AUTOPILOT_MODES.has(trimmedMode)) {
              return badReq(res, `不支持的自动驾驶档位：${trimmedMode}`);
            }
            explicitAutopilotMode = trimmedMode as WorkstationConfig["autopilotMode"];
          }
        }
        const curProfile = deps.getProdProfile();
        let targetEndpoint: string;
        if (typeof body.cloudEndpointUrl === "string" && body.cloudEndpointUrl.trim()) {
          const candidate = body.cloudEndpointUrl.trim();
          if (!isAllowedCloudEndpointUrl(candidate) || inferStage(candidate) !== "prod") {
            return badReq(res, `正式云端网关地址非法或非生产地址：${candidate}`);
          }
          targetEndpoint = candidate;
        } else {
          targetEndpoint = curProfile?.cloudEndpointUrl || DEFAULT_PROD_CLOUD_ENDPOINT_URL;
        }

        const liveCfg = engine.getConfig();
        const isLiveProd = inferStage(liveCfg.cloudEndpointUrl) === "prod";
        const trimStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");
        const candidateToken =
          trimStr(body.cloudAdminToken) ||
          (isLiveProd ? liveCfg.cloudAdminToken.trim() : "") ||
          (curProfile?.cloudAdminToken ?? "").trim();
        const candidateDeviceId = trimStr(body.deviceId) || (curProfile?.deviceId ?? "").trim() || (isLiveProd ? (liveCfg.deviceId ?? "").trim() : "");
        const candidateRefreshToken = trimStr(body.deviceRefreshToken) || (curProfile?.deviceRefreshToken ?? "").trim() || (isLiveProd ? (liveCfg.deviceRefreshToken ?? "").trim() : "");

        const steps: SwitchEnvStepRecord[] = [];
        const s1Start = Date.now();
        if (!candidateToken && !(candidateDeviceId && candidateRefreshToken)) {
          return errJson(res, 401, "PROD_AUTH_REQUIRED", "正式云端尚未授权登录，请输入一次运营口令完成切换");
        }

        let validToken = candidateToken;
        let validDeviceId = candidateDeviceId;
        let validRefreshToken = candidateRefreshToken;
        let needRefresh = !validToken;

        if (validToken) {
          const probe = await probeSwitchCloud({ endpoint: targetEndpoint, token: validToken, action: "admin.getSettingsSnapshot", payload: {}, cloudClientOverride: deps.optsCloudClient });
          if (!probe.ok) {
            if (probe.isAuthRejection) needRefresh = true;
            else return errJson(res, 502, "CLOUD_UNREACHABLE", `正式云端网关连接失败：${probe.message}`);
          }
        }

        if (needRefresh) {
          if (!(candidateDeviceId && candidateRefreshToken)) {
            return errJson(res, 401, "PROD_AUTH_REQUIRED", "正式云端登录凭证已过期，请输入一次运营口令完成切换");
          }
          const refreshed = await deps.runSharedRefreshSession({
            endpoint: targetEndpoint,
            deviceId: candidateDeviceId,
            refreshToken: candidateRefreshToken,
            invokeRefresh: async () => {
              const r = await probeSwitchCloud({
                endpoint: targetEndpoint, token: "", action: "admin.refreshSession",
                payload: { deviceId: candidateDeviceId, refreshToken: candidateRefreshToken }, cloudClientOverride: deps.optsCloudClient,
              });
              if (!r.ok) return r;
              const nextToken = typeof r.data?.token === "string" ? r.data.token.trim() : "";
              if (!nextToken) return { ok: false, isAuthRejection: true, message: "30 天免密设备凭证已过期或已吊销，请输入一次运营口令重新授权" };
              const nextRefresh = typeof r.data?.refreshToken === "string" && r.data.refreshToken.trim() ? r.data.refreshToken.trim() : candidateRefreshToken;
              const nextDevId = typeof r.data?.deviceId === "string" && r.data.deviceId.trim() ? r.data.deviceId.trim() : candidateDeviceId;
              return { ok: true, token: nextToken, refreshToken: nextRefresh, deviceId: nextDevId };
            },
          });
          if (!refreshed.ok) {
            if (refreshed.isAuthRejection) {
              deps.clearInvalidProdProfileCreds();
              return errJson(res, 401, "PROD_AUTH_REQUIRED", "30 天免密设备凭证已过期或已吊销，请输入一次运营口令重新授权");
            }
            return errJson(res, 502, "CLOUD_UNREACHABLE", `正式云端免密续期请求失败：${refreshed.message}`);
          }
          validToken = refreshed.token;
          validDeviceId = refreshed.deviceId;
          validRefreshToken = refreshed.refreshToken;
          const latestProfile = deps.getProdProfile();
          deps.setProdProfile(buildProdProfile({
            cloudEndpointUrl: targetEndpoint, cloudAdminToken: validToken, deviceId: validDeviceId, deviceRefreshToken: validRefreshToken,
            autopilotEnabled: latestProfile?.autopilotEnabled, autopilotMode: latestProfile?.autopilotMode,
          }));
          if (inferStage(engine.getConfig().cloudEndpointUrl) === "prod") {
            deps.setLiveCreds({ cloudAdminToken: validToken, deviceId: validDeviceId, deviceRefreshToken: validRefreshToken });
            engine.applyRefreshedCloudToken({ cloudAdminToken: validToken, deviceId: validDeviceId, deviceRefreshToken: validRefreshToken });
          }
          deps.persistNow();

          const verifyProbe = await probeSwitchCloud({ endpoint: targetEndpoint, token: validToken, action: "admin.getSettingsSnapshot", payload: {}, cloudClientOverride: deps.optsCloudClient });
          if (!verifyProbe.ok) {
            if (verifyProbe.isAuthRejection) {
              deps.clearInvalidProdProfileCreds();
              return errJson(res, 401, "PROD_AUTH_REQUIRED", "30 天免密设备凭证已过期或已吊销，请输入一次运营口令重新授权");
            }
            return errJson(res, 502, "CLOUD_UNREACHABLE", `正式云端网关校验失败：${verifyProbe.message}`);
          }
        }
        steps.push({ id: "auth_verify", label: "核验正式云端凭证", ok: true, durationMs: Date.now() - s1Start });

        const s2Start = Date.now();
        await deps.httpCloudClient?.waitForIdle(2_000);
        if (rejectIfSwitchEnvBlocked()) return;
        const profileNow = deps.getProdProfile();
        const isFreshProdBind = prevStage !== "prod" && !curProfile;
        const desiredAutopilot: boolean | undefined = typeof body.autopilotEnabled === "boolean" ? body.autopilotEnabled
          : body.ensureAutopilot === true ? true
            : typeof profileNow?.autopilotEnabled === "boolean" ? profileNow.autopilotEnabled
              : isFreshProdBind ? false : undefined;
        const desiredMode = explicitAutopilotMode ?? profileNow?.autopilotMode ?? (isFreshProdBind ? ("confirm_once" as const) : undefined);
        if (desiredAutopilot === true) engine.clearManualStop();
        deps.setLiveCreds({
          cloudEndpointUrl: targetEndpoint,
          cloudAdminToken: validToken,
          deviceId: validDeviceId,
          deviceRefreshToken: validRefreshToken,
        });
        engine.updateConfig({
          cloudEndpointUrl: targetEndpoint, cloudAdminToken: validToken, deviceId: validDeviceId, deviceRefreshToken: validRefreshToken,
          prodEndpointLocked: body.lockProdEndpoint !== false,
          ...(typeof desiredAutopilot === "boolean" ? { autopilotEnabled: desiredAutopilot } : {}),
          ...(desiredMode ? { autopilotMode: desiredMode } : {}),
        }, { deferSideEffects: true });
        const liveAfterBind = engine.getConfig();
        deps.setProdProfile(buildProdProfile({
          cloudEndpointUrl: targetEndpoint,
          cloudAdminToken: validToken,
          deviceId: validDeviceId,
          deviceRefreshToken: validRefreshToken,
          autopilotEnabled: liveAfterBind.autopilotEnabled,
          autopilotMode: liveAfterBind.autopilotMode,
        }));
        deps.swapEnvRuntimeSlot(prevStage, "prod");
        if (prevStage !== "prod") clearAuditCheckpointsSafe("prod");
        deps.persistNow();
        steps.push({ id: "bind_and_lock", label: "绑定正式网关并开启防劫持锁", ok: true, durationMs: Date.now() - s2Start });

        const s3Start = Date.now();
        const purged = engine.resetEnvironmentTransientState("prod", { fromStage: prevStage, deferScheduleWake: true });
        steps.push({ id: "purge_transient_errors", label: "清理瞬态故障与当日槽位锁", ok: true, durationMs: Date.now() - s3Start });

        const s4Start = Date.now();
        let syncedCloudSettings: unknown;
        try {
          syncedCloudSettings = await engine.syncCloudSettings();
        } catch (err) {
          console.warn("[workstation] syncCloudSettings failed after switching to prod:", redactSensitiveText(errMsg(err)));
        }
        engine.finalizeEnvironmentSwitch({ skipHeartbeat: true });
        if (prevStage === "prod" && taskQueue.getSnapshot().breakerState === "paused_auth" && !engine.getSnapshot().riskPaused) {
          taskQueue.resume(undefined, { includeDeadLetter: false });
          void taskQueue.drain().catch(logDrainError);
        }
        const heartbeatOk = await engine.sendCloudHeartbeat();
        await deps.syncLocalWebhookToCloudIfMissing(syncedCloudSettings);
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
            snapshot: deps.buildStatePayload(),
          },
        });
      }

      if (target === "staging") {
        const curStagingProfile = deps.getStagingProfile();
        const curProdProfile = deps.getProdProfile();
        const liveBefore = engine.getConfig();
        const rawCandidate = typeof body.cloudEndpointUrl === "string" ? body.cloudEndpointUrl.trim() : "";
        const targetEndpoint =
          rawCandidate ||
          curStagingProfile?.cloudEndpointUrl ||
          (process.env.WXTZ_STAGING_API_URL?.trim() || "");
        if (!targetEndpoint || !isAllowedEndpoint(targetEndpoint) || isLoopbackHttpUrl(targetEndpoint)) {
          return badReq(res, `线上测试（staging）网关地址非法：${targetEndpoint || "(空)"}`);
        }
        const normalizeEndpointKey = (raw: string): string => {
          const c = raw.trim();
          if (!c || !URL.canParse(c)) return c.toLowerCase().replace(/\/+$/, "");
          const u = new URL(c);
          return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
        };
        const prodProtectedKeys = new Set<string>([
          normalizeEndpointKey(DEFAULT_PROD_CLOUD_ENDPOINT_URL),
          ...(curProdProfile?.cloudEndpointUrl ? [normalizeEndpointKey(curProdProfile.cloudEndpointUrl)] : []),
          ...(inferStage(liveBefore.cloudEndpointUrl) === "prod" ? [normalizeEndpointKey(liveBefore.cloudEndpointUrl)] : []),
        ]);
        if (prodProtectedKeys.has(normalizeEndpointKey(targetEndpoint))) {
          return badReq(res, `禁止将正式云端地址作为线上测试（staging）地址切换：${targetEndpoint}`);
        }

        const trimStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");
        const candidateToken =
          trimStr(body.cloudAdminToken) ||
          (inferStage(liveBefore.cloudEndpointUrl) === "staging" ? liveBefore.cloudAdminToken.trim() : "") ||
          (curStagingProfile?.cloudAdminToken ?? "").trim();
        const candidateDeviceId = trimStr(body.deviceId) || (curStagingProfile?.deviceId ?? "").trim();
        const candidateRefreshToken = trimStr(body.deviceRefreshToken) || (curStagingProfile?.deviceRefreshToken ?? "").trim();

        const steps: SwitchEnvStepRecord[] = [];
        const s1Start = Date.now();
        if (!candidateToken && !(candidateDeviceId && candidateRefreshToken)) {
          return errJson(res, 401, "STAGING_AUTH_REQUIRED", "线上测试（staging）尚未授权登录，请输入运营口令完成切换");
        }

        let validToken = candidateToken;
        let validDeviceId = candidateDeviceId;
        let validRefreshToken = candidateRefreshToken;
        let needRefresh = !validToken;

        if (validToken) {
          const probe = await probeSwitchCloud({ endpoint: targetEndpoint, token: validToken, action: "admin.getSettingsSnapshot", payload: {}, cloudClientOverride: deps.optsCloudClient });
          if (!probe.ok) {
            if (probe.isAuthRejection) needRefresh = true;
            else return errJson(res, 502, "CLOUD_UNREACHABLE", `线上测试网关连接失败：${probe.message}`);
          }
        }
        if (needRefresh) {
          if (!(candidateDeviceId && candidateRefreshToken)) {
            return errJson(res, 401, "STAGING_AUTH_REQUIRED", "线上测试（staging）登录凭证已过期，请输入运营口令完成切换");
          }
          const refreshed = await deps.runSharedRefreshSession({
            endpoint: targetEndpoint,
            deviceId: candidateDeviceId,
            refreshToken: candidateRefreshToken,
            invokeRefresh: async () => {
              const r = await probeSwitchCloud({
                endpoint: targetEndpoint, token: "", action: "admin.refreshSession",
                payload: { deviceId: candidateDeviceId, refreshToken: candidateRefreshToken }, cloudClientOverride: deps.optsCloudClient,
              });
              if (!r.ok) return r;
              const nextToken = typeof r.data?.token === "string" ? r.data.token.trim() : "";
              if (!nextToken) return { ok: false, isAuthRejection: true, message: "线上测试设备凭证已过期，请重新输入口令登录" };
              const nextRefresh = typeof r.data?.refreshToken === "string" && r.data.refreshToken.trim() ? r.data.refreshToken.trim() : candidateRefreshToken;
              const nextDevId = typeof r.data?.deviceId === "string" && r.data.deviceId.trim() ? r.data.deviceId.trim() : candidateDeviceId;
              return { ok: true, token: nextToken, refreshToken: nextRefresh, deviceId: nextDevId };
            },
          });
          if (!refreshed.ok) {
            if (refreshed.isAuthRejection) {
              deps.clearInvalidStagingProfileCreds();
              return errJson(res, 401, "STAGING_AUTH_REQUIRED", "线上测试设备凭证已过期或已吊销，请重新输入口令登录");
            }
            return errJson(res, 502, "CLOUD_UNREACHABLE", `线上测试免密续期请求失败：${refreshed.message}`);
          }
          validToken = refreshed.token;
          validDeviceId = refreshed.deviceId;
          validRefreshToken = refreshed.refreshToken;
          const latestStgProfile = deps.getStagingProfile();
          deps.setStagingProfile(buildStagingProfile({
            cloudEndpointUrl: targetEndpoint,
            cloudAdminToken: validToken,
            deviceId: validDeviceId,
            deviceRefreshToken: validRefreshToken,
            autopilotEnabled: latestStgProfile?.autopilotEnabled,
            autopilotMode: latestStgProfile?.autopilotMode,
          }));
          if (inferStage(engine.getConfig().cloudEndpointUrl) === "staging") {
            deps.setLiveCreds({ cloudAdminToken: validToken, deviceId: validDeviceId, deviceRefreshToken: validRefreshToken });
            engine.applyRefreshedCloudToken({ cloudAdminToken: validToken, deviceId: validDeviceId, deviceRefreshToken: validRefreshToken });
          }
          deps.persistNow();
        }
        steps.push({ id: "auth_verify", label: "核验线上测试云端凭证", ok: true, durationMs: Date.now() - s1Start });

        const s2Start = Date.now();
        await deps.httpCloudClient?.waitForIdle(2_000);
        if (rejectIfSwitchEnvBlocked()) return;
        const liveBeforeNow = engine.getConfig();
        if (inferStage(liveBeforeNow.cloudEndpointUrl) === "prod") {
          deps.syncProdProfileFromLiveConfig(liveBeforeNow, { preserveRotatedCreds: true });
        }
        const pauseLiveAutopilot = deps.isLiveDoudianTarget && liveBeforeNow.autopilotEnabled && body.keepAutopilot !== true;
        deps.setStagingProfile(buildStagingProfile({
          cloudEndpointUrl: targetEndpoint,
          cloudAdminToken: validToken,
          deviceId: validDeviceId,
          deviceRefreshToken: validRefreshToken,
          autopilotEnabled: pauseLiveAutopilot ? false : curStagingProfile?.autopilotEnabled,
          autopilotMode: curStagingProfile?.autopilotMode,
        }));
        deps.setLiveCreds({
          cloudEndpointUrl: targetEndpoint,
          cloudAdminToken: validToken,
          deviceId: validDeviceId,
          deviceRefreshToken: validRefreshToken,
        });
        engine.updateConfig({
          cloudEndpointUrl: targetEndpoint,
          cloudAdminToken: validToken,
          deviceId: validDeviceId,
          deviceRefreshToken: validRefreshToken,
          ...(pauseLiveAutopilot ? { autopilotEnabled: false } : {}),
        }, { deferSideEffects: true });
        deps.swapEnvRuntimeSlot(prevStage, "staging");
        if (prevStage !== "staging") clearAuditCheckpointsSafe("staging");
        deps.persistNow();
        steps.push({ id: "bind_staging", label: "切换至线上测试网关（隔离正式凭证）", ok: true, durationMs: Date.now() - s2Start });

        const s3Start = Date.now();
        const purged = engine.resetEnvironmentTransientState("staging", { fromStage: prevStage, deferScheduleWake: true });
        try {
          await engine.syncCloudSettings();
        } catch (err) {
          console.warn("[workstation] syncCloudSettings failed after switching to staging:", redactSensitiveText(errMsg(err)));
        }
        engine.finalizeEnvironmentSwitch();
        steps.push({ id: "purge_transient_errors", label: "清理瞬态故障与当日槽位锁", ok: true, durationMs: Date.now() - s3Start });

        let selfCheck: Awaited<ReturnType<WorkstationAutopilotEngine["runSelfCheck"]>> | undefined;
        if (body.runSelfCheck === true && !engine.isRunning()) {
          const s4Start = Date.now();
          selfCheck = await engine.runSelfCheck({
            mode: "light",
            force: true,
            queueSnapshot: taskQueue.getSnapshot(),
            healedNotes: ["已切换至线上测试环境（正式凭证已隔离保留）"],
          });
          steps.push({ id: "light_self_check", label: "轻量自检", ok: selfCheck.status !== "red", durationMs: Date.now() - s4Start });
        }

        return sendJson(res, 200, {
          ok: true,
          data: {
            target: "staging",
            cloudEndpointUrl: targetEndpoint,
            cloudAdminToken: validToken,
            purged,
            ...(selfCheck ? { selfCheck } : {}),
            steps,
            snapshot: deps.buildStatePayload(),
          },
        });
      }

      const localUrl = typeof body.cloudEndpointUrl === "string" ? body.cloudEndpointUrl.trim() : "";
      if (!localUrl || !isLoopbackHttpUrl(localUrl) || !isAllowedCloudEndpointUrl(localUrl)) {
        return badReq(res, "切换到本地演练环境必须提供合法的本机回环地址（如 http://127.0.0.1:3880/wxtz-api）");
      }
      const steps: SwitchEnvStepRecord[] = [];
      const s1Start = Date.now();
      await deps.httpCloudClient?.waitForIdle(2_000);
      if (rejectIfSwitchEnvBlocked()) return;
      const liveBefore = engine.getConfig();
      const liveBeforeStage = inferStage(liveBefore.cloudEndpointUrl);
      if (liveBeforeStage === "prod") {
        deps.syncProdProfileFromLiveConfig(liveBefore);
      } else if (liveBeforeStage === "staging") {
        deps.syncStagingProfileFromLiveConfig(liveBefore);
      }
      const pauseLiveAutopilot = deps.isLiveDoudianTarget && liveBefore.autopilotEnabled && body.keepAutopilot !== true;
      const localToken = typeof body.cloudAdminToken === "string" ? body.cloudAdminToken.trim() : "";
      deps.setLiveCreds({
        cloudEndpointUrl: localUrl,
        cloudAdminToken: localToken,
        deviceId: "",
        deviceRefreshToken: "",
      });
      engine.updateConfig({
        cloudEndpointUrl: localUrl,
        cloudAdminToken: localToken,
        deviceId: "",
        deviceRefreshToken: "",
        ...(pauseLiveAutopilot ? { autopilotEnabled: false } : {}),
      }, { deferSideEffects: true });
      deps.swapEnvRuntimeSlot(prevStage, "local");
      if (prevStage !== "local") clearAuditCheckpointsSafe("local");
      deps.persistNow();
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
          snapshot: deps.buildStatePayload(),
        },
      });
    } finally {
      switchEnvInFlight = false;
    }
  };

  return {
    "GET /api/workstation/status": (_req, res) =>
      okJson(res, deps.buildStatePayload(), { service: "wxtz-workstation", wsClients: wsHub.clientCount, openApiConfigured: deps.hasOpenApiDriver }),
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
      const body = await readJsonBody(req);
      const healedNotes: string[] = [];
      const patch: Partial<WorkstationConfig> = {};
      const liveCfg = engine.getConfig();
      const isProdLocked = liveCfg.prodEndpointLocked !== false && inferStage(liveCfg.cloudEndpointUrl) === "prod";
      const rawCandidateUrl = typeof body.cloudEndpointUrl === "string" ? body.cloudEndpointUrl.trim() : "";
      const ignoreNonProdHijack = Boolean(isProdLocked && rawCandidateUrl && inferStage(rawCandidateUrl) !== "prod");
      if (!ignoreNonProdHijack) {
        if (rawCandidateUrl && rawCandidateUrl !== liveCfg.cloudEndpointUrl.trim()) {
          if (!isAllowedEndpoint(rawCandidateUrl)) return badReq(res, `云端网关地址不在受信任白名单内：${rawCandidateUrl}`);
          if (liveCfg.cloudEndpointUrl.trim() !== "" && inferStage(rawCandidateUrl) !== inferStage(liveCfg.cloudEndpointUrl)) {
            return errJson(res, 409, "ENV_STAGE_SWITCH_REQUIRED", "自检接口禁止直接跨环境阶段切换云端网关，请使用 /api/workstation/switch-env");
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
        deps.setLiveCreds({
          cloudEndpointUrl: after.cloudEndpointUrl.trim(),
          cloudAdminToken: after.cloudAdminToken.trim(),
        });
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
      const body = await readJsonBody(req);
      const rawSpec = (body.spec ?? body) as unknown as DoudianListingDraftSpec;
      if (!rawSpec || typeof rawSpec !== "object" || !Array.isArray(rawSpec.skus)) return badReq(res, "建品请求缺少合法的 spec 与 skus 数组");
      const spec = engine.resolveListingDraftTemplate(rawSpec);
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
        return errJson(res, 409, "WORKSTATION_BUSY", "工作站正在执行发件或对账任务，请等待当前任务结束后再解除锁定");
      }
      let removed: boolean;
      try {
        removed = removeDispatchCheckpoint(
          deps.resolvedDispatchWalPath,
          weaverId,
          weaverId === "wal_corrupt" ? undefined : (checkpointKey ? { checkpointKey } : { orderIds }),
        );
      } catch (err) {
        if (errMsg(err).includes("AMBIGUOUS_WAL_CHECKPOINT")) {
          return errJson(res, 409, "AMBIGUOUS_WAL_CHECKPOINT", errMsg(err));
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
      okJson(res, deps.buildStatePayload());
    },
    "GET /api/workstation/queue": (_req, res) => okJson(res, taskQueue.getSnapshot()),
    "POST /api/workstation/queue/enqueue": async (req, res) => {
      const body = await readJsonBody(req);
      const kind = String(body.kind ?? "") as WorkstationTaskKind;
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
      okJson(res, { incidents: forensics.listRecentIncidents(limit), incidentsDir: deps.resolvedIncidentsDir || "" });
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
}

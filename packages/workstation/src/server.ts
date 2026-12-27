import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  DOUDIAN_ORIGIN,
  inferEnvStageFromUrl,
  isCloudAuthRejection,
  normalizeDoudianShopSlot,
  resolveDoudianGoldenTemplate,
  validateDoudianListingDraft,
  type ChannelDriverKind,
  type DoudianDeltaProbeSnapshot,
  type DoudianExportReportKind,
  type DoudianListingDraftSpec,
  type DoudianShopProfile,
} from "@wxtz/shared";
import { deriveWorktreePorts } from "@wxtz/shared/worktreePorts";
import type { WorkstationAlertNotifier } from "./alertNotifier.ts";
import {
  WorkstationAutopilotEngine,
  type CloudWorkstationSettings,
  type ProdSwitchStatusSnapshot,
  type WorkstationConfig,
} from "./autopilotEngine.ts";
import { BrowserSession } from "./browserSession.ts";
import { SalesChannelAdapter } from "./channelRouter.ts";
import { DoudianEgoCdpDriver, type WorkstationCloudClient } from "./drivers/egoCdpDriver.ts";
import { DoudianOpenApiDriver, type DoudianOpenApiConfig } from "./drivers/openApiDriver.ts";
import { RiskForensicsStore, findDoudianShopProfile, isLoopbackHttpUrl, redactSensitiveText } from "./ego/riskForensics.ts";
import { createEgoCliTransport, type EgoBrowserTransport } from "./egoDriver.ts";
import { attachCliLifecycleGuards, recordBootAndCheckRestartStorm } from "./engine/processGuards.ts";
import { errMsg, isRecord } from "./fsUtils.ts";
import { DEFAULT_FALLBACK_CARRIER, DEFAULT_MAX_FREIGHT_FEN, DEFAULT_PRIMARY_CARRIER } from "./rules/shipDefaults.ts";
import {
  createHttpCloudClient,
  createSharedRefreshRunner,
  isAllowedCloudEndpointUrl,
  isAllowedWorkstationOrigin,
} from "./server/cloudHttpClient.ts";
import {
  createWorkstationRoutes,
  parseDispatchOptions,
  parseWeaverAddressSyncAction,
  sendJson,
} from "./server/httpRouteHandlers.ts";
import {
  DEFAULT_HOT_FOLDER_DIR,
  DEFAULT_OVERRIDE_PATH,
  DEFAULT_STATE_PATH,
  DEFAULT_WORKSTATION_HOME_DIR,
  ENV_SLOT_FIELD_KEY_SET,
  acquireWorkstationInstanceLock,
  applyEnvSlotToTarget,
  buildEnvRuntimeSlotFromSource,
  buildProdProfile,
  buildStagingProfile,
  collectKnownStagingUrls,
  isLinkedWorktreeRoot,
  isPidAlive,
  loadWorkstationExtState,
  migrateLegacyWorkstationStateIfNeeded,
  resolveWorkstationStatePath,
  saveWorkstationExtState,
  toEnvSlotKey,
  type EnvSlotFieldKey,
  type ExtendedEnvRuntimeSlot,
  type PersistedStagingCloudProfile,
} from "./server/stateMigrationAndLock.ts";
import { DEFAULT_HOT_FOLDER_STABILITY_MS } from "./engine/cruiseAndStockOps.ts";
import {
  DEFAULT_PROD_CLOUD_ENDPOINT_URL,
  DispatchWalStuckError,
  loadDispatchCheckpoints,
  loadWorkstationStateWithBackup,
  normalizeDispatchWalPath,
  saveWorkstationState,
  type EnvRuntimeSlotKey,
  type PersistedEnvRuntimeSlot,
  type PersistedProdCloudProfile,
  type PersistedRiskPauseState,
} from "./stateStore.ts";
import { WorkstationTaskQueue } from "./taskQueue.ts";
import { MinimalWsHub } from "./wsServer.ts";

export {
  DEFAULT_PROD_CLOUD_ENDPOINT_URL,
  DEFAULT_STATE_PATH,
  DEFAULT_WORKSTATION_HOME_DIR,
  acquireWorkstationInstanceLock,
  isAllowedCloudEndpointUrl,
  isAllowedWorkstationOrigin,
  isCloudAuthRejection,
  isPidAlive,
  migrateLegacyWorkstationStateIfNeeded,
  resolveWorkstationStatePath,
};
export type { PersistedProdCloudProfile, ProdSwitchStatusSnapshot };

export interface WorkstationServerOptions {
  port?: number; host?: string; transport?: EgoBrowserTransport; cloudClient?: WorkstationCloudClient;
  alertNotifier?: WorkstationAlertNotifier;
  openApiConfig?: DoudianOpenApiConfig; initialConfig?: Partial<WorkstationConfig>; overridePath?: string;
  statePath?: string | null; queuePath?: string | null; dispatchCheckpointPath?: string | null;
  incidentsDir?: string | null; doudianOrigin?: string; workstationToken?: string; waybillRetryDelaysMs?: readonly number[];
  shopProfiles?: Readonly<Record<string, DoudianShopProfile>>;
  deferAutostart?: boolean;
  nowFn?: () => number;
}

const isLoopbackHost = (addr?: string) => !addr || addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";

function timingSafeTokenEquals(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

const nonEmptyStr = (...candidates: Array<string | undefined>): string => {
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) return c.trim();
  }
  return "";
};

function sendMacDesktopNotification(alert: { title: string; message: string }): void {
  if (process.platform !== "darwin" || process.env.WXTZ_SIM_ONLY === "1" || process.env.WXTZ_DISABLE_DESKTOP_NOTIFY === "1") return;
  const clean = (s: string, max: number) => String(s ?? "").replace(/[\\"]/g, " ").replace(/[\r\n]+/g, " ").trim().slice(0, max);
  execFile(
    "osascript",
    ["-e", `display notification "${clean(alert.message, 160) || "请查看运营总控台"}" with title "${clean(alert.title, 60) || "无限天真助手提醒"}" sound name "Glass"`],
    { timeout: 3000 },
    (err) => {
      if (err) console.warn("[workstation] desktop notification failed:", errMsg(err));
    },
  );
}

export function createWorkstationServer(opts: WorkstationServerOptions = {}) {
  const overridePath = opts.overridePath ?? (process.env.WXTZ_OVERRIDE_PATH?.trim() || DEFAULT_OVERRIDE_PATH);
  const resolvedStatePath = resolveWorkstationStatePath(opts);
  if (resolvedStatePath && path.resolve(resolvedStatePath) === path.resolve(DEFAULT_STATE_PATH)) {
    migrateLegacyWorkstationStateIfNeeded({ targetStatePath: resolvedStatePath, targetOverridePath: overridePath });
  }
  const { state: persisted, corruptBackupPath } = loadWorkstationStateWithBackup(resolvedStatePath);
  const extPersisted = loadWorkstationExtState(resolvedStatePath);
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

  let initialStagingProfile: PersistedStagingCloudProfile | undefined = extPersisted.stagingProfile
    ? { ...extPersisted.stagingProfile }
    : undefined;
  const initialKnownStagingUrls = collectKnownStagingUrls(initialStagingProfile);
  const inferInitialStage = (rawUrl: string) =>
    inferEnvStageFromUrl(rawUrl, initialKnownStagingUrls.length > 0 ? { stagingUrls: initialKnownStagingUrls } : undefined);

  let initialProdProfile: PersistedProdCloudProfile | undefined = persisted.prodProfile
    ? { ...persisted.prodProfile }
    : undefined;
  let _hydratedProdProfile = false;
  if (!initialProdProfile) {
    if (inferInitialStage(cloudEndpointUrl) === "prod") {
      initialProdProfile = buildProdProfile({
        cloudEndpointUrl,
        cloudAdminToken,
        deviceId,
        deviceRefreshToken,
      });
      _hydratedProdProfile = true;
    } else if (inferInitialStage(cloudEndpointUrl) !== "staging" && deviceId && deviceRefreshToken) {
      initialProdProfile = buildProdProfile({
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        deviceId,
        deviceRefreshToken,
      });
      _hydratedProdProfile = true;
    }
  }
  if (!initialStagingProfile && inferInitialStage(cloudEndpointUrl) === "staging") {
    initialStagingProfile = buildStagingProfile({
      cloudEndpointUrl,
      cloudAdminToken,
      deviceId,
      deviceRefreshToken,
    });
  }

  const initialSlotKey = toEnvSlotKey(cloudEndpointUrl, collectKnownStagingUrls(initialStagingProfile));
  const initialEnvSlots: Partial<Record<EnvRuntimeSlotKey, PersistedEnvRuntimeSlot>> = { ...(persisted.envSlots ?? {}) };
  const legacyBootSlot: PersistedEnvRuntimeSlot = buildEnvRuntimeSlotFromSource(persisted);
  const activeBootSlot: PersistedEnvRuntimeSlot = initialEnvSlots[initialSlotKey] ?? legacyBootSlot;
  if (!initialEnvSlots[initialSlotKey] && Object.keys(activeBootSlot).length > 0) {
    initialEnvSlots[initialSlotKey] = activeBootSlot;
  }

  const initialEnvExtSlots: Partial<Record<EnvRuntimeSlotKey, ExtendedEnvRuntimeSlot>> = { ...(extPersisted.envExtSlots ?? {}) };
  const hasPersistedExtSlots = Object.keys(initialEnvExtSlots).length > 0;
  const buildExtSlotFromFields = (src: ExtendedEnvRuntimeSlot): ExtendedEnvRuntimeSlot => {
    const out: ExtendedEnvRuntimeSlot = {};
    if (src.exportCooldownUntil && Object.keys(src.exportCooldownUntil).length > 0) out.exportCooldownUntil = { ...src.exportCooldownUntil };
    if (src.pendingExportTasks && Object.keys(src.pendingExportTasks).length > 0) out.pendingExportTasks = { ...src.pendingExportTasks };
    if (src.pendingExportTaskMeta && Object.keys(src.pendingExportTaskMeta).length > 0) out.pendingExportTaskMeta = { ...src.pendingExportTaskMeta };
    if (src.learnedProductIdBySku && Object.keys(src.learnedProductIdBySku).length > 0) out.learnedProductIdBySku = { ...src.learnedProductIdBySku };
    return out;
  };
  const legacyBootExtSlot = buildExtSlotFromFields({
    exportCooldownUntil: persisted.exportCooldownUntil,
    pendingExportTasks: persisted.pendingExportTasks,
    pendingExportTaskMeta: persisted.pendingExportTaskMeta,
    learnedProductIdBySku: persisted.learnedProductIdBySku,
  });
  const activeBootExtSlot: ExtendedEnvRuntimeSlot = initialEnvExtSlots[initialSlotKey] ?? (hasPersistedExtSlots ? {} : legacyBootExtSlot);
  if (!initialEnvExtSlots[initialSlotKey] && Object.keys(activeBootExtSlot).length > 0) {
    initialEnvExtSlots[initialSlotKey] = activeBootExtSlot;
  }

  const state = {
    prodProfile: initialProdProfile,
    stagingProfile: initialStagingProfile,
    platformShopIdByShop: { ...(extPersisted.platformShopIdByShop ?? {}) } as Record<string, string>,
    envSlots: initialEnvSlots,
    envExtSlots: initialEnvExtSlots,
    cloudSettings: undefined as CloudWorkstationSettings | undefined,
    learnedProductIdBySku: { ...(activeBootExtSlot.learnedProductIdBySku ?? {}) } as Record<string, string>,
    dailySchedule: {} as NonNullable<PersistedEnvRuntimeSlot["dailySchedule"]>,
    dailySlotFailures: {} as NonNullable<PersistedEnvRuntimeSlot["dailySlotFailures"]>,
    syncCursors: {} as NonNullable<PersistedEnvRuntimeSlot["syncCursors"]>,
    processedCsvHashes: {} as Record<string, number>,
    lastDeltaProbe: undefined as DoudianDeltaProbeSnapshot | undefined,
    exportCooldownUntil: { ...(activeBootExtSlot.exportCooldownUntil ?? {}) } as Partial<Record<DoudianExportReportKind, number>>,
    pendingExportTasks: { ...(activeBootExtSlot.pendingExportTasks ?? {}) } as Partial<Record<DoudianExportReportKind, string>>,
    pendingExportTaskMeta: { ...(activeBootExtSlot.pendingExportTaskMeta ?? {}) } as Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>,
    riskPaused: persisted.riskPaused ? { ...persisted.riskPaused } : (undefined as PersistedRiskPauseState | undefined),
    lastAutoStockCruiseAt: undefined as number | undefined,
    lastSyncedTargetStockBySku: undefined as Record<string, number> | undefined,
    bootTimestamps: persisted.bootTimestamps ? [...persisted.bootTimestamps] : ([] as number[]),
  };
  const nowFn = opts.nowFn ?? Date.now;
  const restartStormCheck = resolvedStatePath ? recordBootAndCheckRestartStorm(persisted.bootTimestamps, nowFn()) : undefined;
  if (restartStormCheck) state.bootTimestamps = restartStormCheck.bootTimestamps;
  applyEnvSlotToTarget(state as Record<EnvSlotFieldKey, unknown>, activeBootSlot);
  let engineRef: WorkstationAutopilotEngine | undefined;
  let preserveProdProfileCredsInPersist = false;
  const getKnownStagingUrls = () => collectKnownStagingUrls(state.stagingProfile);
  const inferStageWithKnown = (rawUrl: string) => {
    const stagingUrls = getKnownStagingUrls();
    return inferEnvStageFromUrl(rawUrl, stagingUrls.length > 0 ? { stagingUrls } : undefined);
  };

  const ENV_EXT_SLOT_FIELD_KEYS = new Set<string>([
    "exportCooldownUntil",
    "pendingExportTasks",
    "pendingExportTaskMeta",
    "learnedProductIdBySku",
  ]);

  const syncActiveEnvSlot = (explicitKey?: EnvRuntimeSlotKey) => {
    const key = explicitKey ?? toEnvSlotKey(engineRef?.getConfig().cloudEndpointUrl ?? cloudEndpointUrl, getKnownStagingUrls());
    const slot = buildEnvRuntimeSlotFromSource(state);
    if (Object.keys(slot).length > 0) state.envSlots[key] = slot;
    else delete state.envSlots[key];
    const extSlot = buildExtSlotFromFields(state);
    if (Object.keys(extSlot).length > 0) state.envExtSlots[key] = extSlot;
    else delete state.envExtSlots[key];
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
    if (inferStageWithKnown(ep) !== "prod") return;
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

  const syncStagingProfileFromLiveConfig = (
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
    if (inferStageWithKnown(ep) !== "staging") return;
    const keepProfileCreds = Boolean(
      syncOpts?.preserveRotatedCreds &&
      state.stagingProfile &&
      state.stagingProfile.cloudEndpointUrl === ep &&
      state.stagingProfile.deviceRefreshToken?.trim(),
    );
    state.stagingProfile = buildStagingProfile({
      cloudEndpointUrl: ep,
      cloudAdminToken: keepProfileCreds ? (state.stagingProfile!.cloudAdminToken ?? cfg.cloudAdminToken) : cfg.cloudAdminToken,
      deviceId: keepProfileCreds ? (state.stagingProfile!.deviceId ?? cfg.deviceId) : cfg.deviceId,
      deviceRefreshToken: keepProfileCreds ? state.stagingProfile!.deviceRefreshToken : cfg.deviceRefreshToken,
      autopilotEnabled: typeof cfg.autopilotEnabled === "boolean" ? cfg.autopilotEnabled : state.stagingProfile?.autopilotEnabled,
      autopilotMode: cfg.autopilotMode ?? state.stagingProfile?.autopilotMode,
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
    if (resolvedStatePath) {
      try {
        saveWorkstationExtState(resolvedStatePath, {
          ...(state.stagingProfile ? { stagingProfile: state.stagingProfile } : {}),
          ...(Object.keys(state.platformShopIdByShop).length ? { platformShopIdByShop: state.platformShopIdByShop } : {}),
          ...(Object.keys(state.envExtSlots).length ? { envExtSlots: state.envExtSlots } : {}),
        });
      } catch (err) {
        const info = { statePath: `${resolvedStatePath}.ext.json`, reason: errMsg(err) };
        if (engineRef) engineRef.recordPersistenceFailure("state_save", info.statePath, info.reason);
        else pendingStateSaveErrors.push(info);
      }
    }
    return ok;
  };
  const patchState = <K extends keyof typeof state>(key: K, val: (typeof state)[K]) => {
    state[key] = val;
    if (ENV_SLOT_FIELD_KEY_SET.has(key) || ENV_EXT_SLOT_FIELD_KEYS.has(key)) {
      syncActiveEnvSlot();
    }
    persistNow();
  };
  if (resolvedStatePath) persistNow();

  const runSharedRefreshSession = createSharedRefreshRunner();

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
      syncStagingProfileFromLiveConfig({ cloudEndpointUrl, cloudAdminToken, deviceId, deviceRefreshToken });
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
    opts.doudianOrigin ?? (!opts.transport ? (process.env.WXTZ_DOUDIAN_ORIGIN?.trim() || DOUDIAN_ORIGIN) : (process.env.WXTZ_DOUDIAN_ORIGIN?.trim() || undefined));
  const isLiveDoudianTarget = Boolean(resolvedDoudianOrigin && !isLoopbackHttpUrl(resolvedDoudianOrigin));

  const browserSession = new BrowserSession({ nowFn: opts.nowFn });
  let egoDriverRef: DoudianEgoCdpDriver | undefined;
  const transport = opts.transport ?? createEgoCliTransport({
    spaceName: process.env.WXTZ_EGO_SPACE_NAME?.trim() || "wxtz-doudian-workstation",
    ...(resolvedDoudianOrigin ? { doudianOrigin: resolvedDoudianOrigin } : {}),
    forensics,
    incidentsDir: resolvedIncidentsDir,
    browserSession,
    getCloudEndpointUrl: () => {
      const activeRun = engineRef?.getActiveRunCloudEndpointUrl();
      return activeRun && isLoopbackHttpUrl(activeRun) ? activeRun : (engineRef?.getConfig().cloudEndpointUrl || cloudEndpointUrl);
    },
    getSourceCloudEndpointUrl: () => engineRef?.getActiveRunCloudEndpointUrl(),
    getCloudEnvStage: () => engineRef?.getCloudEnvStage(),
    getSourceEnvStage: () => engineRef?.getActiveRunEnvStage(),
    getLogicalShopId: () => engineRef?.getConfig().doudianShopId ?? mergedInit.doudianShopId ?? "D1",
    getShopProfiles: () => egoDriverRef?.getShopProfiles(),
    getShopBindings: () => egoDriverRef?.getShopBindings(),
    getObservedShopId: () => egoDriverRef?.getObservedShopId() ?? forensics.getRecentObservedShopId(),
    getPendingCancelWeaverNo: () => engineRef?.getActiveCancelPickupWeaverNo(),
    shouldAbort: () => engineRef?.isAborting() ?? false,
  });

  const resolvedDispatchWalPath =
    opts.dispatchCheckpointPath !== undefined
      ? normalizeDispatchWalPath(opts.dispatchCheckpointPath)
      : resolvedStatePath
        ? `${resolvedStatePath}.dispatch-wal.json`
        : null;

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
    getCloudEnvStage: () => engineRef?.getCloudEnvStage(),
    ...(opts.waybillRetryDelaysMs ? { waybillRetryDelaysMs: opts.waybillRetryDelaysMs } : {}),
  });
  egoDriverRef = egoDriver;
  if (opts.shopProfiles) egoDriver.setShopProfiles(opts.shopProfiles);
  egoDriver.setForensics(forensics);
  const mergedShopBindings = { ...state.platformShopIdByShop, ...egoDriver.getShopBindings() };
  if (Object.keys(mergedShopBindings).length > 0) {
    egoDriver.setShopBindings(mergedShopBindings);
    state.platformShopIdByShop = mergedShopBindings;
  }
  egoDriver.setShopBindingsObserver((bindings) => {
    state.platformShopIdByShop = { ...bindings };
    persistNow();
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
      getShopProfiles: () => egoDriver.getShopProfiles(),
      getShopBindings: () => egoDriver.getShopBindings(),
      getObservedShopId: () => egoDriver.getObservedShopId(),
    })
    : undefined;
  const initialDriver: ChannelDriverKind = mergedInit.channelDriver === "doudian_openapi" && openApiDriver ? "doudian_openapi" : "ego_cdp";
  const adapter = new SalesChannelAdapter({ activeDriver: initialDriver, egoDriver, ...(openApiDriver ? { openApiDriver } : {}) });

  const wsHub = new MinimalWsHub();
  let taskQueueRef: WorkstationTaskQueue | undefined;
  const buildProdSwitchStatus = (liveCfg: WorkstationConfig): ProdSwitchStatusSnapshot => {
    const isCurrentlyProd = inferStageWithKnown(liveCfg.cloudEndpointUrl) === "prod";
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
  const buildStagingSwitchStatus = (liveCfg: WorkstationConfig) => {
    const isCurrentlyStaging = inferStageWithKnown(liveCfg.cloudEndpointUrl) === "staging";
    const profile = state.stagingProfile;
    const stagingEndpointUrl =
      profile?.cloudEndpointUrl ||
      (isCurrentlyStaging ? liveCfg.cloudEndpointUrl.trim() : (process.env.WXTZ_STAGING_API_URL?.trim() || ""));
    const stagingToken = profile
      ? (profile.cloudAdminToken ?? "").trim()
      : isCurrentlyStaging
        ? liveCfg.cloudAdminToken.trim()
        : "";
    const stagingDevId = profile
      ? (profile.deviceId ?? "").trim()
      : isCurrentlyStaging
        ? (liveCfg.deviceId ?? "").trim()
        : "";
    const stagingRefresh = profile
      ? (profile.deviceRefreshToken ?? "").trim()
      : isCurrentlyStaging
        ? (liveCfg.deviceRefreshToken ?? "").trim()
        : "";
    return {
      stagingEndpointUrl,
      hasStagingToken: Boolean(stagingToken),
      hasStagingDeviceRefreshToken: Boolean(stagingDevId && stagingRefresh),
      ...(stagingDevId ? { stagingDeviceId: stagingDevId } : {}),
    };
  };
  const buildCombinedEnvSlots = () => {
    const activeKey = toEnvSlotKey(engineRef?.getConfig().cloudEndpointUrl ?? cloudEndpointUrl, getKnownStagingUrls());
    const out: Record<string, Record<string, unknown>> = {};
    for (const key of ["prod", "staging", "local"] as const) {
      const base = key === activeKey ? buildEnvRuntimeSlotFromSource(state) : (state.envSlots[key] ?? {});
      const ext = key === activeKey ? buildExtSlotFromFields(state) : (state.envExtSlots[key] ?? {});
      const combined = { ...base, ...ext };
      if (Object.keys(combined).length > 0) out[key] = combined;
    }
    return out;
  };
  const buildStatePayload = (snap?: ReturnType<WorkstationAutopilotEngine["getSnapshot"]>) => ({
    ...(snap ?? engine.getSnapshot()),
    ...(taskQueueRef ? { queue: taskQueueRef.getSnapshot() } : {}),
    prodSwitchStatus: buildProdSwitchStatus(engine.getConfig()),
    stagingSwitchStatus: buildStagingSwitchStatus(engine.getConfig()),
    envSlots: buildCombinedEnvSlots(),
    shopBindings: egoDriver.getShopBindings(),
  });

  const initialShopSlot = mergedInit.doudianShopId ?? "D1";
  const initialGoldenTemplate = resolveDoudianGoldenTemplate(
    findDoudianShopProfile(initialShopSlot, egoDriver.getShopProfiles()),
    {
      templateProductId: mergedInit.templateProductId ?? DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
      leafCategoryId: mergedInit.leafCategoryId ?? DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
    },
  );
  const engine = new WorkstationAutopilotEngine({
    adapter, egoDriver, cloud, forensics, browserSession,
    ...(opts.shopProfiles ? { shopProfiles: opts.shopProfiles } : {}),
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
      csvHotFolderDir: DEFAULT_HOT_FOLDER_DIR,
      ...mergedInit,
      templateProductId: initialGoldenTemplate.templateProductId,
      leafCategoryId: initialGoldenTemplate.leafCategoryId,
      cloudEndpointUrl,
      cloudAdminToken,
      ...(deviceId ? { deviceId } : {}),
      ...(deviceRefreshToken ? { deviceRefreshToken } : {}),
      alertWebhookUrl: initialAlertWebhookUrl,
      channelDriver: initialDriver,
    },
    onConfigPersist: (cfg) => {
      syncProdProfileFromLiveConfig(cfg, { preserveRotatedCreds: preserveProdProfileCredsInPersist });
      syncStagingProfileFromLiveConfig(cfg, { preserveRotatedCreds: preserveProdProfileCredsInPersist });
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
      if (
        breaker === "paused_auth" ||
        breaker === "paused_captcha" ||
        (breaker === "paused_manual" && engine.getConfig().autopilotEnabled)
      ) {
        taskQueueRef.resume(undefined, { includeDeadLetter: false });
      }
      void taskQueueRef.drain().catch((err) => {
        console.warn("[workstation] taskQueue.drain failed on idle:", errMsg(err));
      });
    },
    onStop: () => { taskQueueRef?.pause("paused_manual"); },
    onStateChange: (snap) => { wsHub.broadcastJson({ type: "workstation_state", data: buildStatePayload(snap) }); },
  });
  engineRef = engine;
  engine.setHotFolderPolicy({ scopeByEnv: true, minFileStabilityMs: DEFAULT_HOT_FOLDER_STABILITY_MS });
  engine.setKnownStagingUrls(getKnownStagingUrls());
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
  if (resolvedDispatchWalPath) {
    try {
      loadDispatchCheckpoints(resolvedDispatchWalPath);
    } catch (walErr) {
      if (walErr instanceof DispatchWalStuckError) {
        engine.recordDispatchWalStuck(walErr.entries, walErr.message);
      }
    }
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
          const rawSpec = (p.spec ?? p) as unknown as DoudianListingDraftSpec;
          if (!rawSpec || typeof rawSpec !== "object" || !Array.isArray(rawSpec.skus)) {
            throw new Error("建品任务缺少合法的 spec 与 skus 数组");
          }
          const spec = engine.resolveListingDraftTemplate(rawSpec);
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
      const snap = (prefetchedSettings ?? (await cloud.invoke("admin.getSettingsSnapshot", {}))) as
        | { alertWebhook?: { hasUrl?: boolean } }
        | null
        | undefined;
      if (snap && snap.alertWebhook && snap.alertWebhook.hasUrl === false) {
        await cloud.invoke("admin.setAlertWebhook", {
          url: localUrl,
          enabled: liveCfg.alertWebhookEnabled !== false,
        });
      }
    } catch (err) {
      console.warn("[workstation] syncLocalWebhookToCloudIfMissing failed:", redactSensitiveText(errMsg(err)));
    }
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
        void taskQueue.drain().catch((err) => {
          console.warn("[workstation] taskQueue.drain failed on boot:", errMsg(err));
        });
      }
    }
    void syncLocalWebhookToCloudIfMissing();
  };
  if (!opts.deferAutostart) startBootAutopilotAndQueue();

  const swapEnvRuntimeSlot = (fromStage: EnvRuntimeSlotKey, toStage: EnvRuntimeSlotKey) => {
    if (fromStage === toStage) return;
    const exported = engine.exportEnvironmentRuntimeSlot();
    const outgoing = buildEnvRuntimeSlotFromSource({
      ...exported,
      ...(Object.keys(egoDriver.getSyncCursors()).length ? { syncCursors: egoDriver.getSyncCursors() } : {}),
    });
    if (Object.keys(outgoing).length > 0) state.envSlots[fromStage] = outgoing;
    else delete state.envSlots[fromStage];
    const outgoingExt = buildExtSlotFromFields({
      exportCooldownUntil: exported.exportCooldownUntil,
      pendingExportTasks: exported.pendingExportTasks,
      pendingExportTaskMeta: exported.pendingExportTaskMeta,
      learnedProductIdBySku: egoDriver.getLearnedProductIds(),
    });
    if (Object.keys(outgoingExt).length > 0) state.envExtSlots[fromStage] = outgoingExt;
    else delete state.envExtSlots[fromStage];
    const incoming: PersistedEnvRuntimeSlot = state.envSlots[toStage] ?? {};
    const incomingExt: ExtendedEnvRuntimeSlot = state.envExtSlots[toStage] ?? {};
    egoDriver.setSyncCursors(incoming.syncCursors);
    egoDriver.setLearnedProductIds(incomingExt.learnedProductIdBySku);
    engine.swapEnvironmentRuntimeSlot({ ...incoming, ...incomingExt });
    applyEnvSlotToTarget(state as Record<EnvSlotFieldKey, unknown>, incoming);
    state.exportCooldownUntil = { ...(incomingExt.exportCooldownUntil ?? {}) };
    state.pendingExportTasks = { ...(incomingExt.pendingExportTasks ?? {}) };
    state.pendingExportTaskMeta = { ...(incomingExt.pendingExportTaskMeta ?? {}) };
    state.learnedProductIdBySku = { ...(incomingExt.learnedProductIdBySku ?? {}) };
  };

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

  const clearInvalidStagingProfileCreds = () => {
    if (!state.stagingProfile) return;
    state.stagingProfile = {
      cloudEndpointUrl: state.stagingProfile.cloudEndpointUrl,
      ...(state.stagingProfile.deviceId ? { deviceId: state.stagingProfile.deviceId } : {}),
      ...(typeof state.stagingProfile.autopilotEnabled === "boolean" ? { autopilotEnabled: state.stagingProfile.autopilotEnabled } : {}),
      ...(state.stagingProfile.autopilotMode ? { autopilotMode: state.stagingProfile.autopilotMode } : {}),
      updatedAt: Date.now(),
    };
    persistNow();
  };

  const routeDeps = {
    engine,
    taskQueue,
    wsHub,
    forensics,
    cloud,
    httpCloudClient,
    optsCloudClient: opts.cloudClient,
    workstationToken,
    isLiveDoudianTarget,
    hasOpenApiDriver: Boolean(openApiDriver),
    resolvedDispatchWalPath,
    resolvedIncidentsDir,
    defaultMorningDispatchTimeCst: "10:30",
    defaultDispatchTimeCst: "15:30",
    getLiveCreds: () => ({ cloudEndpointUrl, cloudAdminToken, deviceId, deviceRefreshToken }),
    setLiveCreds: (next: {
      cloudEndpointUrl?: string;
      cloudAdminToken?: string;
      deviceId?: string;
      deviceRefreshToken?: string;
    }) => {
      if (next.cloudEndpointUrl !== undefined) cloudEndpointUrl = next.cloudEndpointUrl;
      if (next.cloudAdminToken !== undefined) cloudAdminToken = next.cloudAdminToken;
      if (next.deviceId !== undefined) deviceId = next.deviceId;
      if (next.deviceRefreshToken !== undefined) deviceRefreshToken = next.deviceRefreshToken;
    },
    getProdProfile: () => state.prodProfile,
    setProdProfile: (profile: PersistedProdCloudProfile | undefined) => { state.prodProfile = profile; },
    clearInvalidProdProfileCreds,
    syncProdProfileFromLiveConfig,
    getStagingProfile: () => state.stagingProfile,
    setStagingProfile: (profile: PersistedStagingCloudProfile | undefined) => {
      state.stagingProfile = profile;
      engine.setKnownStagingUrls(getKnownStagingUrls());
    },
    clearInvalidStagingProfileCreds,
    syncStagingProfileFromLiveConfig,
    getKnownStagingUrls,
    setPreserveProdProfileCreds: (val: boolean) => { preserveProdProfileCredsInPersist = val; },
    swapEnvRuntimeSlot,
    persistNow,
    buildStatePayload: () => buildStatePayload(),
    runSharedRefreshSession,
    syncLocalWebhookToCloudIfMissing,
  };
  const routes = createWorkstationRoutes(routeDeps);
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
    socket.on("error", (err) => {
      console.warn("[workstation] ws upgrade socket error:", errMsg(err));
      try { socket.destroy(); } catch (destroyErr) { console.warn("[workstation] ws upgrade socket destroy failed:", errMsg(destroyErr)); }
    });
    const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!isLoopbackHost(req.socket?.remoteAddress) || !isAllowedWorkstationOrigin(reqOrigin, cloudEndpointUrl)) {
      try { socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); } catch (err) { console.warn("[workstation] ws upgrade 403 write failed:", errMsg(err)); }
      socket.destroy();
      return;
    }
    const upgradeUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const wsToken = (typeof req.headers["x-workstation-token"] === "string" ? req.headers["x-workstation-token"].trim() : "") || (upgradeUrl.searchParams.get("token") ?? "").trim();
    if (!timingSafeTokenEquals(wsToken, workstationToken)) {
      try { socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); } catch (err) { console.warn("[workstation] ws upgrade 401 write failed:", errMsg(err)); }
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

function hasPersistedCloudEndpoint(statePath: string | null): boolean {
  if (!statePath) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as unknown;
    return isRecord(parsed)
      && isRecord(parsed.config)
      && typeof parsed.config.cloudEndpointUrl === "string"
      && parsed.config.cloudEndpointUrl.trim().length > 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      console.warn(`[wxtz-workstation] inspect persisted cloudEndpointUrl failed for ${statePath}:`, errMsg(err));
    }
    return false;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  let canonicalRoot = repoRoot;
  try {
    canonicalRoot = fs.realpathSync(repoRoot);
  } catch (err) {
    console.warn(`[wxtz-workstation] realpath failed for ${repoRoot}:`, errMsg(err));
  }
  const isLinked = isLinkedWorktreeRoot(canonicalRoot);
  const derivedPorts = deriveWorktreePorts(canonicalRoot, isLinked);
  const rawPort = Number(env.WXTZ_WORKSTATION_PORT ?? derivedPorts.workstationPort);
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : derivedPorts.workstationPort;
  const rawHost = String(env.WXTZ_WORKSTATION_HOST ?? "127.0.0.1").trim();
  const host = rawHost === "127.0.0.1" || rawHost === "localhost" || rawHost === "::1" ? rawHost : "127.0.0.1";
  const cliStatePath = resolveWorkstationStatePath({}, env, canonicalRoot);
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
  const hasEnvEndpoint = Boolean(env.WXTZ_CLOUD_API_URL?.trim());
  const rawEnvDevPort = Number(env.WXTZ_DEV_PORT);
  const effectiveDevPort = Number.isInteger(rawEnvDevPort) && rawEnvDevPort >= 1 && rawEnvDevPort <= 65535
    ? rawEnvDevPort
    : derivedPorts.devPort;
  const defaultCloudEndpointUrl = isLinked && !hasEnvEndpoint && !hasPersistedCloudEndpoint(cliStatePath)
    ? `http://127.0.0.1:${effectiveDevPort}/wxtz-api`
    : undefined;
  const cliInitialConfig: Partial<WorkstationConfig> = {
    ...(env.WXTZ_DOUDIAN_SHOP_ID?.trim() ? { doudianShopId: normalizeDoudianShopSlot(env.WXTZ_DOUDIAN_SHOP_ID) } : {}),
    ...(env.WXTZ_HOT_FOLDER_DIR?.trim() ? { csvHotFolderDir: env.WXTZ_HOT_FOLDER_DIR.trim() } : {}),
    ...(defaultCloudEndpointUrl ? { cloudEndpointUrl: defaultCloudEndpointUrl } : {}),
  };
  const { server, engine, taskQueue, wsHub, start, waitForCloudIdle, closeTransport } = createWorkstationServer({
    port, host,
    deferAutostart: true,
    ...(cliStatePath ? { statePath: cliStatePath } : {}),
    ...(env.WXTZ_QUEUE_PATH?.trim() ? { queuePath: env.WXTZ_QUEUE_PATH.trim() } : {}),
    ...(env.WXTZ_DISPATCH_WAL_PATH?.trim() ? { dispatchCheckpointPath: env.WXTZ_DISPATCH_WAL_PATH.trim() } : {}),
    ...(env.WXTZ_OVERRIDE_PATH?.trim() ? { overridePath: env.WXTZ_OVERRIDE_PATH.trim() } : {}),
    ...(Object.keys(cliInitialConfig).length > 0 ? { initialConfig: cliInitialConfig } : {}),
  });
  attachCliLifecycleGuards({ env, server, engine, taskQueue, wsHub, waitForCloudIdle, closeTransport, releaseInstanceLock });
  server.listen(port, host, () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    start();
    console.log(`[wxtz-workstation] READY http://${host}:${actualPort} (ws://${host}:${actualPort})`);
  });
}

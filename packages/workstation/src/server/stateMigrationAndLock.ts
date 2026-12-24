import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inferEnvStageFromUrl, type DoudianExportReportKind } from "@wxtz/shared";
import type { WorkstationConfig } from "../autopilotEngine.ts";
import {
  normalizeLogicalShopSlot,
  normalizePlatformShopId,
  resolveStagingUrlsFromEnv,
} from "../ego/riskForensics.ts";
import { errMsg, isRecord, readJsonSafe, writeFileAtomic0600 } from "../fsUtils.ts";
import {
  DispatchWalStuckError,
  type EnvRuntimeSlotKey,
  type PersistedEnvRuntimeSlot,
  type PersistedProdCloudProfile,
} from "../stateStore.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export const DEFAULT_WORKSTATION_HOME_DIR = path.join(os.homedir(), ".wxtz-workstation");
export const DEFAULT_OVERRIDE_PATH = path.join(DEFAULT_WORKSTATION_HOME_DIR, "locators.override.json");
export const DEFAULT_STATE_PATH = path.join(DEFAULT_WORKSTATION_HOME_DIR, "workstation-state.json");
export const DEFAULT_HOT_FOLDER_DIR = path.join(DEFAULT_WORKSTATION_HOME_DIR, "csv-hotfolder");
const LEGACY_LOCAL_DEV_OVERRIDE_PATH = path.join(REPO_ROOT, ".local-dev", "locators.override.json");
const LEGACY_LOCAL_DEV_STATE_PATH = path.join(REPO_ROOT, ".local-dev", "workstation-state.json");
const LEGACY_LOCAL_DEV_HOT_FOLDER_DIR = path.join(REPO_ROOT, ".local-dev", "csv-hotfolder");

export const ENV_SLOT_FIELD_KEYS = [
  "dailySchedule",
  "dailySlotFailures",
  "syncCursors",
  "lastDeltaProbe",
  "lastAutoStockCruiseAt",
  "lastSyncedTargetStockBySku",
  "cloudSettings",
  "processedCsvHashes",
] as const;
export type EnvSlotFieldKey = (typeof ENV_SLOT_FIELD_KEYS)[number];
export const ENV_SLOT_FIELD_KEY_SET: ReadonlySet<string> = new Set<string>(ENV_SLOT_FIELD_KEYS);
const ENV_SLOT_RECORD_DEFAULT_KEYS = new Set<EnvSlotFieldKey>([
  "dailySchedule",
  "dailySlotFailures",
  "syncCursors",
  "processedCsvHashes",
]);

function warnIfNotEnoent(err: unknown, context: string): void {
  if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
    console.warn(`[workstation] ${context}:`, errMsg(err));
  }
}

function atomicCopyFile0600(srcPath: string, dstPath: string, transformText?: (raw: string) => string): boolean {
  if (!fs.existsSync(srcPath) || fs.existsSync(dstPath)) return false;
  fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
  const raw = transformText ? transformText(fs.readFileSync(srcPath, "utf8")) : fs.readFileSync(srcPath);
  writeFileAtomic0600(dstPath, raw, { throwOnError: true });
  return true;
}

function quarantineStaleLegacyWal(legacyWalPath: string): string | null {
  const backupPath = `${legacyWalPath}.stale-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.bak`;
  try {
    fs.renameSync(legacyWalPath, backupPath);
    return backupPath;
  } catch (err) {
    warnIfNotEnoent(err, `quarantine stale legacy WAL ${legacyWalPath} failed`);
    return null;
  }
}

function reconcileLegacyWalMigration(
  legacyWalPath: string,
  targetWalPath: string,
  opts: { activeStateMigration: boolean; deferLegacyUnlink?: boolean },
): { migrated: boolean; pendingLegacyUnlink: boolean } {
  if (!fs.existsSync(legacyWalPath)) return { migrated: false, pendingLegacyUnlink: false };
  const targetWalExists = fs.existsSync(targetWalPath);

  let legacyBuf: Buffer;
  try {
    legacyBuf = fs.readFileSync(legacyWalPath);
  } catch (err) {
    if (!opts.activeStateMigration && targetWalExists) {
      console.warn(`[workstation] legacy WAL ${legacyWalPath} unreadable while target WAL is active:`, errMsg(err));
      return { migrated: false, pendingLegacyUnlink: false };
    }
    throw new DispatchWalStuckError(
      [{ weaverId: "wal_corrupt", weaverNo: "WAL迁移不可读", orderIds: [] }],
      `旧路径发件 WAL 不可读（${errMsg(err)}），已停写保留原文件防丢单`,
    );
  }

  if (targetWalExists) {
    let targetBuf: Buffer;
    try {
      targetBuf = fs.readFileSync(targetWalPath);
    } catch (err) {
      if (!opts.activeStateMigration) {
        console.warn(`[workstation] target WAL ${targetWalPath} unreadable during legacy WAL check:`, errMsg(err));
        return { migrated: false, pendingLegacyUnlink: false };
      }
      throw new DispatchWalStuckError(
        [{ weaverId: "wal_corrupt", weaverNo: "WAL迁移冲突", orderIds: [] }],
        `目标发件 WAL 不可读且旧路径仍存在未清理 WAL（${errMsg(err)}），已按 Fail-Closed 停写`,
      );
    }
    if (!legacyBuf.equals(targetBuf)) {
      if (!opts.activeStateMigration) {
        const quarantinedPath = quarantineStaleLegacyWal(legacyWalPath);
        console.warn(
          `[workstation] target WAL ${targetWalPath} already active and differs from stale legacy WAL ${legacyWalPath}; keeping target authoritative${quarantinedPath ? ` and quarantined legacy WAL to ${quarantinedPath}` : ""}`,
        );
        return { migrated: false, pendingLegacyUnlink: false };
      }
      throw new DispatchWalStuckError(
        [{ weaverId: "wal_corrupt", weaverNo: "WAL迁移冲突", orderIds: [] }],
        "旧路径与目标路径同时存在内容不一致的发件 WAL，已保留两份检查点并停写，请先人工核查合并",
      );
    }
    if (opts.deferLegacyUnlink) {
      return { migrated: false, pendingLegacyUnlink: true };
    }
    try {
      fs.unlinkSync(legacyWalPath);
    } catch (err) {
      warnIfNotEnoent(err, `remove duplicate legacy WAL ${legacyWalPath} failed`);
    }
    return { migrated: true, pendingLegacyUnlink: false };
  }

  fs.mkdirSync(path.dirname(targetWalPath), { recursive: true, mode: 0o700 });
  writeFileAtomic0600(targetWalPath, legacyBuf, { throwOnError: true });
  if (opts.deferLegacyUnlink) {
    return { migrated: true, pendingLegacyUnlink: true };
  }
  if (fs.existsSync(targetWalPath)) {
    try {
      fs.unlinkSync(legacyWalPath);
    } catch (err) {
      warnIfNotEnoent(err, `remove legacy WAL ${legacyWalPath} failed`);
    }
  }
  return { migrated: true, pendingLegacyUnlink: false };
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

  const legacyStateExists = fs.existsSync(legacyStatePath);
  if (!legacyStateExists) {
    return { migrated: false };
  }

  const targetStateExists = fs.existsSync(targetStatePath);
  const activeStateMigration = !targetStateExists;
  const legacyWalPath = `${legacyStatePath}.dispatch-wal.json`;
  const targetWalPath = `${targetStatePath}.dispatch-wal.json`;

  const walOutcome = reconcileLegacyWalMigration(legacyWalPath, targetWalPath, {
    activeStateMigration,
    deferLegacyUnlink: activeStateMigration,
  });

  if (!activeStateMigration) {
    return { migrated: walOutcome.migrated };
  }

  const migratedState = atomicCopyFile0600(legacyStatePath, targetStatePath, (raw) => {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isRecord(parsed) && isRecord(parsed.config) && parsed.config.csvHotFolderDir === legacyHotFolderDir) {
        return JSON.stringify({ ...parsed, config: { ...parsed.config, csvHotFolderDir: targetHotFolderDir } }, null, 2);
      }
    } catch (err) {
      console.warn(`[workstation] parse legacy state JSON failed for ${legacyStatePath}:`, errMsg(err));
    }
    return raw;
  });
  if (!migratedState || !fs.existsSync(targetStatePath)) return { migrated: walOutcome.migrated };

  const companionPairs: Array<[string, string]> = [
    [`${legacyStatePath}.queue.json`, `${targetStatePath}.queue.json`],
    [`${legacyStatePath}.ext.json`, `${targetStatePath}.ext.json`],
    [legacyOverridePath, targetOverridePath],
  ];
  for (const [src, dst] of companionPairs) {
    try {
      if (atomicCopyFile0600(src, dst) && fs.existsSync(dst)) fs.unlinkSync(src);
    } catch (err) {
      console.warn(`[workstation] migrate companion file ${src} failed:`, errMsg(err));
    }
  }
  if (walOutcome.pendingLegacyUnlink && fs.existsSync(targetWalPath)) {
    try {
      fs.unlinkSync(legacyWalPath);
    } catch (err) {
      warnIfNotEnoent(err, `remove legacy WAL ${legacyWalPath} failed`);
    }
  }
  try {
    fs.unlinkSync(legacyStatePath);
  } catch (err) {
    warnIfNotEnoent(err, `remove legacy state ${legacyStatePath} failed`);
  }
  return { migrated: true };
}

export function buildEnvRuntimeSlotFromSource(
  source: Partial<Record<EnvSlotFieldKey, unknown>>,
): PersistedEnvRuntimeSlot {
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

export function applyEnvSlotToTarget(
  target: Record<EnvSlotFieldKey, unknown>,
  slot: PersistedEnvRuntimeSlot,
): void {
  const slotRecord = slot as Record<EnvSlotFieldKey, unknown>;
  for (const key of ENV_SLOT_FIELD_KEYS) {
    const val = slotRecord[key];
    if (key === "lastAutoStockCruiseAt") {
      target[key] = typeof val === "number" ? val : undefined;
    } else if (ENV_SLOT_RECORD_DEFAULT_KEYS.has(key)) {
      target[key] = val && typeof val === "object" ? { ...(val as Record<string, unknown>) } : {};
    } else {
      target[key] = val && typeof val === "object" ? { ...(val as Record<string, unknown>) } : undefined;
    }
  }
}

export function toEnvSlotKey(rawUrl: string, stagingUrls?: readonly string[]): EnvRuntimeSlotKey {
  const effectiveStaging = stagingUrls?.length ? stagingUrls : resolveStagingUrlsFromEnv();
  const stage = inferEnvStageFromUrl(rawUrl, effectiveStaging.length > 0 ? { stagingUrls: effectiveStaging } : undefined);
  return stage === "prod" || stage === "staging" ? stage : "local";
}

export type PersistedStagingCloudProfile = PersistedProdCloudProfile;

export interface ExtendedEnvRuntimeSlot {
  exportCooldownUntil?: Partial<Record<DoudianExportReportKind, number>>;
  pendingExportTasks?: Partial<Record<DoudianExportReportKind, string>>;
  pendingExportTaskMeta?: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>;
  learnedProductIdBySku?: Record<string, string>;
}

export interface WorkstationExtState {
  stagingProfile?: PersistedStagingCloudProfile;
  platformShopIdByShop?: Record<string, string>;
  envExtSlots?: Partial<Record<EnvRuntimeSlotKey, ExtendedEnvRuntimeSlot>>;
}

const VALID_EXPORT_KINDS = new Set<DoudianExportReportKind>(["orders", "aftersales", "parcels", "shipping_bills"]);

function sanitizeProfile(raw: unknown): PersistedStagingCloudProfile | undefined {
  if (!isRecord(raw)) return undefined;
  const cloudEndpointUrl = typeof raw.cloudEndpointUrl === "string" ? raw.cloudEndpointUrl.trim() : "";
  if (!cloudEndpointUrl) return undefined;
  const cloudAdminToken = typeof raw.cloudAdminToken === "string" ? raw.cloudAdminToken.trim() : "";
  const deviceId = typeof raw.deviceId === "string" ? raw.deviceId.trim() : "";
  const deviceRefreshToken = typeof raw.deviceRefreshToken === "string" ? raw.deviceRefreshToken.trim() : "";
  const mode = raw.autopilotMode === "assist_fill" || raw.autopilotMode === "confirm_once" || raw.autopilotMode === "full_auto"
    ? raw.autopilotMode
    : undefined;
  const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0 ? raw.updatedAt : Date.now();
  return {
    cloudEndpointUrl,
    ...(cloudAdminToken ? { cloudAdminToken } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(deviceRefreshToken ? { deviceRefreshToken } : {}),
    ...(typeof raw.autopilotEnabled === "boolean" ? { autopilotEnabled: raw.autopilotEnabled } : {}),
    ...(mode ? { autopilotMode: mode } : {}),
    updatedAt,
  };
}

function sanitizeExtSlot(raw: unknown): ExtendedEnvRuntimeSlot | undefined {
  if (!isRecord(raw)) return undefined;
  const out: ExtendedEnvRuntimeSlot = {};
  if (isRecord(raw.exportCooldownUntil)) {
    const cd: Partial<Record<DoudianExportReportKind, number>> = {};
    for (const [k, v] of Object.entries(raw.exportCooldownUntil)) {
      if (VALID_EXPORT_KINDS.has(k as DoudianExportReportKind) && typeof v === "number" && Number.isFinite(v) && v > 0) {
        cd[k as DoudianExportReportKind] = v;
      }
    }
    if (Object.keys(cd).length > 0) out.exportCooldownUntil = cd;
  }
  if (isRecord(raw.pendingExportTasks)) {
    const pt: Partial<Record<DoudianExportReportKind, string>> = {};
    for (const [k, v] of Object.entries(raw.pendingExportTasks)) {
      if (VALID_EXPORT_KINDS.has(k as DoudianExportReportKind) && typeof v === "string" && v.trim()) {
        pt[k as DoudianExportReportKind] = v.trim();
      }
    }
    if (Object.keys(pt).length > 0) out.pendingExportTasks = pt;
  }
  if (isRecord(raw.pendingExportTaskMeta)) {
    const pm: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>> = {};
    for (const [k, v] of Object.entries(raw.pendingExportTaskMeta)) {
      if (
        VALID_EXPORT_KINDS.has(k as DoudianExportReportKind) &&
        isRecord(v) &&
        typeof v.taskId === "string" &&
        v.taskId.trim() &&
        typeof v.createdAt === "number" &&
        Number.isFinite(v.createdAt) &&
        v.createdAt > 0
      ) {
        pm[k as DoudianExportReportKind] = { taskId: v.taskId.trim(), createdAt: v.createdAt };
      }
    }
    if (Object.keys(pm).length > 0) out.pendingExportTaskMeta = pm;
  }
  if (isRecord(raw.learnedProductIdBySku)) {
    const lp: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.learnedProductIdBySku)) {
      const sku = k.trim().toUpperCase();
      const pid = typeof v === "string" ? v.trim() : "";
      if (sku && pid) lp[sku] = pid;
    }
    if (Object.keys(lp).length > 0) out.learnedProductIdBySku = lp;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function loadWorkstationExtState(statePath?: string | null): WorkstationExtState {
  if (!statePath) return {};
  const parsed = readJsonSafe(`${statePath}.ext.json`);
  if (!isRecord(parsed)) return {};
  const out: WorkstationExtState = {};
  const sp = sanitizeProfile(parsed.stagingProfile);
  if (sp) out.stagingProfile = sp;
  if (isRecord(parsed.platformShopIdByShop)) {
    const bindings: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.platformShopIdByShop)) {
      const slot = normalizeLogicalShopSlot(k);
      const pid = normalizePlatformShopId(v);
      if (slot && pid) bindings[slot] = pid;
    }
    if (Object.keys(bindings).length > 0) out.platformShopIdByShop = bindings;
  }
  if (isRecord(parsed.envExtSlots)) {
    const slots: Partial<Record<EnvRuntimeSlotKey, ExtendedEnvRuntimeSlot>> = {};
    for (const k of ["prod", "staging", "local"] as const) {
      const s = sanitizeExtSlot(parsed.envExtSlots[k]);
      if (s) slots[k] = s;
    }
    if (Object.keys(slots).length > 0) out.envExtSlots = slots;
  }
  return out;
}

export function saveWorkstationExtState(statePath: string | null | undefined, ext: WorkstationExtState): void {
  if (!statePath) return;
  writeFileAtomic0600(`${statePath}.ext.json`, `${JSON.stringify(ext, null, 2)}\n`);
}

export function collectKnownStagingUrls(
  stagingProfile?: PersistedStagingCloudProfile,
  extraUrls?: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const out: string[] = [];
  const add = (raw?: string) => {
    const clean = String(raw ?? "").trim();
    if (clean && !out.includes(clean)) out.push(clean);
  };
  add(stagingProfile?.cloudEndpointUrl);
  for (const u of resolveStagingUrlsFromEnv(env)) add(u);
  for (const u of extraUrls ?? []) add(u);
  return out;
}

export function buildStagingProfile(input: {
  cloudEndpointUrl: string;
  cloudAdminToken?: string;
  deviceId?: string;
  deviceRefreshToken?: string;
  autopilotEnabled?: boolean;
  autopilotMode?: WorkstationConfig["autopilotMode"];
}): PersistedStagingCloudProfile {
  return buildProdProfile(input);
}

export function buildProdProfile(input: {
  cloudEndpointUrl: string;
  cloudAdminToken?: string;
  deviceId?: string;
  deviceRefreshToken?: string;
  autopilotEnabled?: boolean;
  autopilotMode?: WorkstationConfig["autopilotMode"];
}): PersistedProdCloudProfile {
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
}

export function isLinkedWorktreeRoot(repoRoot: string = REPO_ROOT): boolean {
  const dotGitPath = path.join(repoRoot, ".git");
  try {
    return fs.statSync(dotGitPath).isFile();
  } catch (err) {
    warnIfNotEnoent(err, `stat ${dotGitPath} failed`);
    return false;
  }
}

export function resolveWorkstationStatePath(
  opts: { statePath?: string | null; transport?: unknown } = {},
  env: NodeJS.ProcessEnv = process.env,
  repoRoot: string = REPO_ROOT,
): string | null {
  if (opts.statePath !== undefined) return opts.statePath;
  if (opts.transport) return null;
  const explicitEnv = env.WXTZ_STATE_PATH?.trim();
  if (explicitEnv) return explicitEnv;
  if (isLinkedWorktreeRoot(repoRoot)) {
    return path.join(repoRoot, ".local-dev", "workstation-state.json");
  }
  return DEFAULT_STATE_PATH;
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
          } catch (err) {
            warnIfNotEnoent(err, `release instance lock ${lockPath} failed`);
          }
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
            } catch (unlinkErr) {
              warnIfNotEnoent(unlinkErr, `remove symlink lock ${lockPath} failed`);
            }
            continue;
          }
          if (st.isFile()) {
            rawPid = fs.readFileSync(lockPath, "utf8").trim();
          }
        } catch (statErr) {
          warnIfNotEnoent(statErr, `inspect instance lock ${lockPath} failed`);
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
        } catch (staleErr) {
          warnIfNotEnoent(staleErr, `remove stale lock ${lockPath} failed`);
        }
      }
    }
    return { acquired: false, lockPath, holderPid: 0 };
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch (err) {
      warnIfNotEnoent(err, `remove temp lock ${tempPath} failed`);
    }
  }
}

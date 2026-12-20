import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inferEnvStageFromUrl } from "@wxtz/shared";
import type { WorkstationConfig } from "../autopilotEngine.ts";
import { errMsg, isRecord } from "../fsUtils.ts";
import type {
  EnvRuntimeSlotKey,
  PersistedEnvRuntimeSlot,
  PersistedProdCloudProfile,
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
    } catch (err) {
      console.warn(`[workstation] parse legacy state JSON failed for ${legacyStatePath}:`, errMsg(err));
    }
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
    } catch (err) {
      console.warn(`[workstation] migrate companion file ${src} failed:`, errMsg(err));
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

export function toEnvSlotKey(rawUrl: string): EnvRuntimeSlotKey {
  const stage = inferEnvStageFromUrl(rawUrl);
  return stage === "prod" || stage === "staging" ? stage : "local";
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

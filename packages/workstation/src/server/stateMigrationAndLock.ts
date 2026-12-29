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
} from "../ego/riskForensics.ts";
import { errMsg, isRecord, readJsonSafe, writeFileAtomic0600 } from "../fsUtils.ts";
import {
  DEFAULT_PROD_CLOUD_ENDPOINT_URL,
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

export function toEnvSlotKey(rawUrl: string): EnvRuntimeSlotKey {
  return inferEnvStageFromUrl(rawUrl) === "prod" ? "prod" : "local";
}

export interface ExtendedEnvRuntimeSlot {
  exportCooldownUntil?: Partial<Record<DoudianExportReportKind, number>>;
  pendingExportTasks?: Partial<Record<DoudianExportReportKind, string>>;
  pendingExportTaskMeta?: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>;
  learnedProductIdBySku?: Record<string, string>;
}

export interface WorkstationExtState {
  platformShopIdByShop?: Record<string, string>;
  envExtSlots?: Partial<Record<EnvRuntimeSlotKey, ExtendedEnvRuntimeSlot>>;
}

const VALID_EXPORT_KINDS = new Set<DoudianExportReportKind>(["orders", "aftersales", "parcels", "shipping_bills"]);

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

export function isLegacyStagingBootUrl(
  statePath: string | null | undefined,
  candidateUrl: string,
  prodProfileUrl?: string,
): boolean {
  const norm = (raw: string | undefined) => String(raw ?? "").trim().replace(/\/+$/, "").toLowerCase();
  const target = norm(candidateUrl);
  if (!target || target === norm(DEFAULT_PROD_CLOUD_ENDPOINT_URL)) return false;
  if (prodProfileUrl && norm(prodProfileUrl) === target) return false;
  if (URL.canParse(candidateUrl)) {
    const parsedUrl = new URL(candidateUrl);
    if (parsedUrl.protocol === "https:" && /(?:^|[-_.])staging(?:$|[-_.])/i.test(parsedUrl.hostname)) return true;
  }
  if (!statePath) return false;
  const parsed = readJsonSafe(`${statePath}.ext.json`);
  const legacyUrl = isRecord(parsed) && isRecord(parsed.stagingProfile) && typeof parsed.stagingProfile.cloudEndpointUrl === "string"
    ? norm(parsed.stagingProfile.cloudEndpointUrl)
    : "";
  return Boolean(legacyUrl && legacyUrl === target);
}

export function loadWorkstationExtState(statePath?: string | null): WorkstationExtState {
  if (!statePath) return {};
  const parsed = readJsonSafe(`${statePath}.ext.json`);
  if (!isRecord(parsed)) return {};
  const out: WorkstationExtState = {};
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
    for (const k of ["prod", "local"] as const) {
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

const REAP_LOCK_SUFFIX = ".reap.lock";
const REAP_LOCK_CORRUPT_GRACE_MS = 2_000;
const REAP_LOCK_DEFAULT_WAIT_MS = 2_000;
const REAP_LOCK_DEFAULT_POLL_MS = 10;
const REAP_LOCK_MAX_FAST_RETRIES = 8;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const ACTIVE_REAP_LOCKS = new Set<string>();
const OPEN_LOCK_FLAGS = fs.constants.O_RDONLY
  | (fs.constants.O_NOFOLLOW ?? 0)
  | (fs.constants.O_NONBLOCK ?? 0);

type LockStaleDecision = { reapable: true } | { reapable: false; holderPid: number | null };

interface InspectedLockFile {
  exists: boolean;
  stat: fs.Stats | null;
  isSymlink: boolean;
  raw: string;
  inspectError: unknown;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === code;
}

function finiteOrDefault(value: unknown, fallback: number, min = 0): number {
  if (value === null || value === undefined || value === "") return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(min, num) : fallback;
}

function sleepSyncMs(ms: number): void {
  if (Number.isFinite(ms) && ms > 0) Atomics.wait(LOCK_SLEEP_BUF, 0, 0, Math.trunc(ms));
}

function parseReapLockPayload(raw: string): { valid: boolean; pid: number | null; nonce: string | null } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return { valid: false, pid: null, nonce: null };
    const pid = parsed.pid;
    const nonce = typeof parsed.nonce === "string" ? parsed.nonce : null;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0
      ? { valid: true, pid, nonce }
      : { valid: false, pid: null, nonce: null };
  } catch (err) {
    if (raw.trim().length > 0 && !(err instanceof SyntaxError)) {
      console.warn("[workstation] parse reap lock payload failed:", errMsg(err));
    }
    return { valid: false, pid: null, nonce: null };
  }
}

function inspectLockFile(targetPath: string): InspectedLockFile {
  if (!fs.constants.O_NOFOLLOW) {
    try {
      const lst = fs.lstatSync(targetPath);
      if (lst.isSymbolicLink()) return { exists: true, stat: lst, isSymlink: true, raw: "", inspectError: null };
      if (!lst.isFile()) return { exists: true, stat: lst, isSymlink: false, raw: "", inspectError: null };
    } catch (err) {
      if (isErrnoCode(err, "ENOENT")) return { exists: false, stat: null, isSymlink: false, raw: "", inspectError: null };
      console.warn(`[workstation] inspect lock ${targetPath} failed:`, errMsg(err));
      return { exists: true, stat: null, isSymlink: false, raw: "", inspectError: err };
    }
  }
  let fd: number | null = null;
  try {
    fd = fs.openSync(targetPath, OPEN_LOCK_FLAGS);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { exists: true, stat, isSymlink: false, raw: "", inspectError: null };
    }
    const raw = fs.readFileSync(fd, "utf8");
    return { exists: true, stat, isSymlink: false, raw, inspectError: null };
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) return { exists: false, stat: null, isSymlink: false, raw: "", inspectError: null };
    if (isErrnoCode(err, "ELOOP")) return { exists: true, stat: null, isSymlink: true, raw: "", inspectError: null };
    if (isErrnoCode(err, "EISDIR")) return { exists: true, stat: null, isSymlink: false, raw: "", inspectError: null };
    console.warn(`[workstation] inspect lock ${targetPath} failed:`, errMsg(err));
    return { exists: true, stat: null, isSymlink: false, raw: "", inspectError: err };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (closeErr) { warnIfNotEnoent(closeErr, `close lock fd ${targetPath} failed`); }
    }
  }
}

function evaluateTargetDecision(
  inspected: InspectedLockFile,
  evaluate: (st: fs.Stats, raw: string) => LockStaleDecision,
): LockStaleDecision {
  if (inspected.isSymlink) return { reapable: true };
  if (!inspected.stat || !inspected.stat.isFile()) return { reapable: false, holderPid: null };
  return evaluate(inspected.stat, inspected.raw);
}

function unlinkOwnedLockFile(
  lockPath: string,
  myStat: fs.Stats,
  matchesOwner: (raw: string) => boolean,
): void {
  const inspected = inspectLockFile(lockPath);
  if (!inspected.exists || inspected.isSymlink) return;
  if (inspected.inspectError) throw inspected.inspectError;
  if (!inspected.stat || !inspected.stat.isFile()) return;
  if (inspected.stat.dev === myStat.dev && inspected.stat.ino === myStat.ino && matchesOwner(inspected.raw)) {
    fs.unlinkSync(lockPath);
  }
}

function createIdempotentLockRelease(
  lockPath: string,
  myStat: fs.Stats,
  matchesOwner: (raw: string) => boolean,
  opts?: { useReapMutex?: boolean; onReleased?: () => void },
): () => void {
  const useReapMutex = opts?.useReapMutex === true;
  const onReleased = opts?.onReleased;
  let released = false;
  return () => {
    if (released) return;
    if (useReapMutex) {
      const reapLock = acquireInstanceReapMutex(lockPath, REAP_LOCK_DEFAULT_WAIT_MS);
      if (!reapLock.acquired) {
        console.warn(`[workstation] release instance lock ${lockPath} deferred: reap mutex busy`);
        return;
      }
      try {
        try {
          unlinkOwnedLockFile(lockPath, myStat, matchesOwner);
          released = true;
        } catch (err) {
          warnIfNotEnoent(err, `release instance lock ${lockPath} failed`);
        }
      } finally {
        reapLock.release();
      }
      return;
    }
    released = true;
    try {
      unlinkOwnedLockFile(lockPath, myStat, matchesOwner);
    } catch (err) {
      warnIfNotEnoent(err, `release instance lock ${lockPath} failed`);
    } finally {
      if (onReleased) onReleased();
    }
  };
}

function reapLockIfStillStale(
  targetPath: string,
  evaluate: (st: fs.Stats, raw: string) => LockStaleDecision,
): { reaped: boolean; holderPid: number | null; preservedReapPath?: string } {
  const reapPath = `${targetPath}.reap-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(targetPath, reapPath);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) return { reaped: true, holderPid: null };
    console.warn(`[workstation] move stale lock ${targetPath} to ${reapPath} failed:`, errMsg(err));
    return { reaped: false, holderPid: null };
  }
  let shouldUnlinkReap = false;
  try {
    const inspected = inspectLockFile(reapPath);
    if (!inspected.exists) return { reaped: true, holderPid: null };
    if (inspected.inspectError || (!inspected.isSymlink && !inspected.stat)) {
      console.warn(`[workstation] could not verify reaped lock ${reapPath}; preserving file for diagnostics`);
      return { reaped: false, holderPid: null, preservedReapPath: reapPath };
    }
    const decision = evaluateTargetDecision(inspected, evaluate);
    if (decision.reapable) {
      shouldUnlinkReap = true;
      return { reaped: true, holderPid: null };
    }
    if (!inspected.stat || !inspected.stat.isFile()) {
      if (!fs.existsSync(targetPath)) {
        try {
          fs.renameSync(reapPath, targetPath);
          console.warn(`[workstation] restored displaced non-file lock ${targetPath}`);
          return { reaped: false, holderPid: decision.holderPid };
        } catch (restoreErr) {
          console.warn(`[workstation] failed to restore non-file lock ${targetPath}; preserving ${reapPath}:`, errMsg(restoreErr));
          return { reaped: false, holderPid: decision.holderPid, preservedReapPath: reapPath };
        }
      }
      console.warn(`[workstation] reaped non-file lock ${targetPath}; preserving ${reapPath} for diagnostics`);
      return { reaped: false, holderPid: decision.holderPid, preservedReapPath: reapPath };
    }
    try {
      fs.linkSync(reapPath, targetPath);
      shouldUnlinkReap = true;
      return { reaped: false, holderPid: decision.holderPid };
    } catch (restoreErr) {
      console.warn(`[workstation] failed to restore live lock ${targetPath}; preserving ${reapPath}:`, errMsg(restoreErr));
      return { reaped: false, holderPid: decision.holderPid, preservedReapPath: reapPath };
    }
  } catch (err) {
    console.warn(`[workstation] error rechecking reaped lock ${reapPath}; preserving file:`, errMsg(err));
    return { reaped: false, holderPid: null, preservedReapPath: reapPath };
  } finally {
    if (shouldUnlinkReap) {
      try {
        fs.unlinkSync(reapPath);
      } catch (err) {
        warnIfNotEnoent(err, `remove reaped lock ${reapPath} failed`);
      }
    }
  }
}

function acquireInstanceReapMutex(
  lockPath: string,
  maxReapWaitMs = REAP_LOCK_DEFAULT_WAIT_MS,
): { acquired: true; release: () => void } | { acquired: false } {
  const reapLockPath = `${lockPath}${REAP_LOCK_SUFFIX}`;
  const resolvedReapKey = path.resolve(reapLockPath);
  if (ACTIVE_REAP_LOCKS.has(resolvedReapKey)) return { acquired: false };
  const waitMs = finiteOrDefault(maxReapWaitMs, REAP_LOCK_DEFAULT_WAIT_MS, 0);
  const startedAt = Date.now();
  const deadlineMs = startedAt + waitMs;
  const nonce = crypto.randomBytes(8).toString("hex");
  const payload = JSON.stringify({ pid: process.pid, nonce, startedAtMs: startedAt });
  const tmpReapPath = `${reapLockPath}.tmp-${process.pid}-${startedAt}-${nonce}`;
  const evaluateReapLock = (st: fs.Stats, raw: string): LockStaleDecision => {
    const parsed = parseReapLockPayload(raw);
    if (parsed.valid && parsed.pid !== null && !isPidAlive(parsed.pid)) return { reapable: true };
    if (!parsed.valid && Math.max(0, Date.now() - st.mtimeMs) >= REAP_LOCK_CORRUPT_GRACE_MS) return { reapable: true };
    return { reapable: false, holderPid: parsed.pid };
  };
  const matchesOwner = (raw: string): boolean => {
    const parsed = parseReapLockPayload(raw);
    return parsed.valid && parsed.pid === process.pid && parsed.nonce === nonce;
  };

  fs.writeFileSync(tmpReapPath, payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    const myStat = fs.statSync(tmpReapPath);
    let fastRetries = 0;
    for (;;) {
      try {
        fs.linkSync(tmpReapPath, reapLockPath);
        ACTIVE_REAP_LOCKS.add(resolvedReapKey);
        return {
          acquired: true,
          release: createIdempotentLockRelease(reapLockPath, myStat, matchesOwner, {
            useReapMutex: false,
            onReleased: () => ACTIVE_REAP_LOCKS.delete(resolvedReapKey),
          }),
        };
      } catch (err) {
        if (!isErrnoCode(err, "EEXIST")) throw err;
      }
      const inspected = inspectLockFile(reapLockPath);
      if (!inspected.exists) {
        const allowFast = fastRetries < (waitMs === 0 ? 1 : REAP_LOCK_MAX_FAST_RETRIES);
        if (allowFast && (Date.now() < deadlineMs || fastRetries === 0)) {
          fastRetries += 1;
          continue;
        }
      } else if (!inspected.inspectError && (inspected.isSymlink || inspected.stat)) {
        const decision = evaluateTargetDecision(inspected, evaluateReapLock);
        if (decision.reapable && reapLockIfStillStale(reapLockPath, evaluateReapLock).reaped) {
          const allowFast = fastRetries < (waitMs === 0 ? 1 : REAP_LOCK_MAX_FAST_RETRIES);
          if (allowFast && (Date.now() < deadlineMs || fastRetries === 0)) {
            fastRetries += 1;
            continue;
          }
        }
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) return { acquired: false };
      sleepSyncMs(Math.max(1, Math.min(REAP_LOCK_DEFAULT_POLL_MS, remainingMs)));
    }
  } finally {
    try {
      fs.unlinkSync(tmpReapPath);
    } catch (err) {
      warnIfNotEnoent(err, `remove temp reap lock ${tmpReapPath} failed`);
    }
  }
}

export function acquireWorkstationInstanceLock(
  statePath: string,
  pid = process.pid,
  nowFn: () => number = Date.now,
  opts?: { isPidAlive?: (p: number) => boolean; maxReapWaitMs?: number },
): { acquired: true; lockPath: string; release: () => void } | { acquired: false; lockPath: string; holderPid: number } {
  const lockPath = `${statePath}.lock`;
  const isPidAliveFn = opts?.isPidAlive ?? isPidAlive;
  const evaluateLock = (st: fs.Stats, raw: string): LockStaleDecision => {
    const rawPid = raw.trim();
    const existingPid = /^\d+$/.test(rawPid) ? Number(rawPid) : NaN;
    if (Number.isInteger(existingPid) && existingPid > 0 && isPidAliveFn(existingPid)) {
      return { reapable: false, holderPid: existingPid };
    }
    if (!rawPid && st.mtimeMs > 0 && nowFn() - st.mtimeMs < 2_000) {
      return { reapable: false, holderPid: 0 };
    }
    return { reapable: true };
  };
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const tempPath = `${lockPath}.tmp.${pid}.${crypto.randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tempPath, `${pid}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    const myStat = fs.statSync(tempPath);
    const reapLock = acquireInstanceReapMutex(lockPath, opts?.maxReapWaitMs);
    if (!reapLock.acquired) {
      return { acquired: false, lockPath, holderPid: 0 };
    }
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          fs.linkSync(tempPath, lockPath);
          return {
            acquired: true,
            lockPath,
            release: createIdempotentLockRelease(lockPath, myStat, (raw) => raw.trim() === String(pid), {
              useReapMutex: true,
            }),
          };
        } catch (err) {
          if (!isErrnoCode(err, "EEXIST")) throw err;
        }
        const inspected = inspectLockFile(lockPath);
        if (!inspected.exists) continue;
        if (inspected.inspectError || (!inspected.isSymlink && !inspected.stat)) {
          return { acquired: false, lockPath, holderPid: 0 };
        }
        const decision = evaluateTargetDecision(inspected, evaluateLock);
        if (!decision.reapable) {
          return { acquired: false, lockPath, holderPid: decision.holderPid ?? 0 };
        }
        const reapRes = reapLockIfStillStale(lockPath, evaluateLock);
        if (reapRes.reaped) continue;
        return { acquired: false, lockPath, holderPid: reapRes.holderPid ?? 0 };
      }
      return { acquired: false, lockPath, holderPid: 0 };
    } finally {
      reapLock.release();
    }
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch (err) {
      warnIfNotEnoent(err, `remove temp lock ${tempPath} failed`);
    }
  }
}

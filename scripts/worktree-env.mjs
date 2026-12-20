import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAIN_WORKTREE_PORTS, deriveWorktreePorts } from "@wxtz/shared/worktreePorts";

export { MAIN_WORKTREE_PORTS, deriveWorktreePorts };

let manifestWriteSeq = 0;

function realpathSafe(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function nonEmptyString(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parsePortCandidate(raw, allowZero) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string" && raw.trim() === "") return undefined;
  const n = Number(raw);
  const min = allowZero ? 0 : 1;
  return Number.isInteger(n) && n >= min && n <= 65535 ? n : undefined;
}

function pickPort(overrideVal, envVal, fallback, allowZeroOverride) {
  const fromOverride = parsePortCandidate(overrideVal, allowZeroOverride);
  if (fromOverride !== undefined) return fromOverride;
  const fromEnv = parsePortCandidate(envVal, false);
  if (fromEnv !== undefined) return fromEnv;
  return fallback;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++manifestWriteSeq}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch (unlinkErr) {
      if (unlinkErr && typeof unlinkErr === "object" && "code" in unlinkErr && unlinkErr.code !== "ENOENT") {
        console.warn(`[worktree-env] remove temp manifest failed: ${tmpPath}`);
      }
    }
    throw err;
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === "object" && "code" in err && err.code === "EPERM");
  }
}

export function isLinkedGitWorktree(repoRoot) {
  const root = realpathSafe(repoRoot);
  const dotGitPath = path.join(root, ".git");
  try {
    if (fs.statSync(dotGitPath).isFile()) return true;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code !== "ENOENT") {
      return false;
    }
  }
  try {
    const out = execFileSync(
      "git",
      ["rev-parse", "--git-dir", "--git-common-dir"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    const [rawGitDir, rawCommonDir] = out.split(/\r?\n/);
    if (rawGitDir && rawCommonDir) {
      return realpathSafe(path.resolve(root, rawGitDir)) !== realpathSafe(path.resolve(root, rawCommonDir));
    }
  } catch {
    return false;
  }
  return false;
}

export function resolveWorktreeEnv(repoRoot, env = process.env, overrides = {}) {
  const canonicalRoot = realpathSafe(repoRoot);
  const isLinked = isLinkedGitWorktree(canonicalRoot);
  const derived = deriveWorktreePorts(canonicalRoot, isLinked);
  const overrideDataDir = nonEmptyString(overrides.dataDir);
  const envDataDir = nonEmptyString(env.WXTZ_DEV_DATA_DIR);
  const dataDir = path.resolve(overrideDataDir ?? envDataDir ?? path.join(canonicalRoot, ".local-dev"));
  const defaultStatePath = isLinked
    ? path.join(canonicalRoot, ".local-dev", "workstation-state.json")
    : path.join(os.homedir(), ".wxtz-workstation", "workstation-state.json");
  const workstationStatePath = nonEmptyString(overrides.statePath)
    ?? nonEmptyString(env.WXTZ_STATE_PATH)
    ?? defaultStatePath;
  return {
    repoRoot: canonicalRoot,
    isLinkedWorktree: isLinked,
    slot: derived.slot,
    devPort: pickPort(overrides.devPort, env.WXTZ_DEV_PORT, derived.devPort, true),
    workstationPort: pickPort(overrides.workstationPort, env.WXTZ_WORKSTATION_PORT, derived.workstationPort, false),
    previewPort: pickPort(overrides.previewPort, env.WXTZ_PREVIEW_PORT, derived.previewPort, true),
    dataDir,
    workstationStatePath,
  };
}

const SERVICE_OWNED_PORT_FIELD = {
  "dev-server": "devPort",
  "preview-html": "previewPort",
  workstation: "workstationPort",
};

export function writeWorktreeEnvManifest(dataDir, meta = {}) {
  const manifestPath = path.join(path.resolve(dataDir), "worktree-env.json");
  let prev = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (isPlainObject(parsed)) prev = parsed;
  } catch {
    prev = {};
  }
  const updatedAt = new Date().toISOString();
  const prevServices = isPlainObject(prev.services) ? prev.services : {};
  const serviceName = nonEmptyString(meta.service);
  const ownedPortField = serviceName ? SERVICE_OWNED_PORT_FIELD[serviceName] : undefined;
  const services = serviceName
    ? {
        ...prevServices,
        [serviceName]: {
          ...(meta.pid !== undefined ? { pid: meta.pid } : {}),
          ...(meta.port !== undefined ? { port: meta.port } : {}),
          updatedAt,
        },
      }
    : prevServices;
  const merged = { ...prev, ...meta };
  if (ownedPortField) {
    for (const field of Object.values(SERVICE_OWNED_PORT_FIELD)) {
      if (field !== ownedPortField && prev[field] !== undefined && prevServices[Object.keys(SERVICE_OWNED_PORT_FIELD).find((k) => SERVICE_OWNED_PORT_FIELD[k] === field)]) {
        merged[field] = prev[field];
      }
    }
  }
  const manifest = {
    ...merged,
    ...(Object.keys(services).length > 0 ? { services } : {}),
    updatedAt,
  };
  writeJsonAtomic(manifestPath, manifest);
  return { manifestPath, manifest };
}

function readPidFromFile(filePath, isInstanceJson) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.isSymbolicLink()) return null;
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return null;
  }
  if (!raw) return null;
  if (isInstanceJson) {
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) && Number.isInteger(parsed.pid) && parsed.pid > 0
        ? parsed.pid
        : null;
    } catch {
      return null;
    }
  }
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

export function inspectWorktreeActivePids(worktreePath, isPidAliveFn = isPidAlive) {
  const localDevDir = path.join(path.resolve(worktreePath), ".local-dev");
  const candidateNames = new Set([
    "db.json.lock",
    "instance.json",
    "workstation-state.json.lock",
  ]);
  try {
    for (const entry of fs.readdirSync(localDevDir, { withFileTypes: true })) {
      if (entry.name.endsWith(".lock")) candidateNames.add(entry.name);
    }
  } catch {
    return [];
  }
  const holders = [];
  for (const name of Array.from(candidateNames).sort()) {
    const filePath = path.join(localDevDir, name);
    const pid = readPidFromFile(filePath, name === "instance.json");
    if (pid !== null && isPidAliveFn(pid)) {
      holders.push({ pid, file: path.posix.join(".local-dev", name), path: filePath });
    }
  }
  return holders;
}

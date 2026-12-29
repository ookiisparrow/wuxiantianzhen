#!/usr/bin/env node
/**
 * macOS LaunchAgent manager for wxtz-workstation (:3881), local admin dev (:3880), and flever sentinel.
 * Workstation runs from an immutable detached git worktree symlink (`~/.wxtz-workstation/current`).
 * Usage: node scripts/manage-daemons.mjs <install|restart|status|uninstall|deploy-release|rollback-release> [...]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = os.homedir();
const LAUNCH_AGENTS_DIR = path.join(HOME, "Library", "LaunchAgents");
const WORKSTATION_HOME = path.join(HOME, ".wxtz-workstation");
const WORKSTATION_CURRENT_LINK = path.join(WORKSTATION_HOME, "current");
const LOG_DIR = path.join(WORKSTATION_HOME, "logs");
const NODE_BIN = process.execPath;
const UID = typeof process.getuid === "function" ? process.getuid() : Number(execFileSync("id", ["-u"], { encoding: "utf8" }).trim());
const DAEMON_PATH_ENV = [path.dirname(NODE_BIN), path.join(HOME, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
const SAFE_RELEASE_ID_RE = /^[A-Za-z0-9._-]+$/;
const PENDING_WAL_STATUSES = new Set(["submitting", "pending_waybill_upload"]);

const SERVICES = {
  workstation: {
    key: "workstation", label: "com.wxtz.workstation", title: "自动寄件助手工作站 (:3881)",
    port: 3881, scriptRel: "packages/workstation/src/server.ts", healthUrl: "http://127.0.0.1:3881/health",
    statusUrl: "http://127.0.0.1:3881/api/workstation/status",
    isolatedRelease: true,
    env: { WXTZ_WORKSTATION_HOST: "127.0.0.1", WXTZ_WORKSTATION_PORT: "3881" },
  },
  admin: {
    key: "admin", label: "com.wxtz.admin-dev", title: "本地网页运营总控台 (:3880)",
    port: 3880, scriptRel: "scripts/dev-server.ts", healthUrl: "http://127.0.0.1:3880/",
    isolatedRelease: false,
    env: { WXTZ_DEV_HOST: process.env.WXTZ_DEV_HOST?.trim() || "127.0.0.1", WXTZ_DEV_AUTO_CRON: "1" },
  },
  sentinel: {
    key: "sentinel", label: "com.wxtz.flever-sentinel", title: "备店 flever 只读漂移哨兵 (07:30/19:30)",
    port: null, scriptRel: "scripts/flever-drift-sentinel.mjs", healthUrl: null,
    isolatedRelease: false,
    calendarIntervals: [{ Hour: 7, Minute: 30 }, { Hour: 19, Minute: 30 }],
    env: {},
  },
};

const escXml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const plistPathFor = (svc) => path.join(LAUNCH_AGENTS_DIR, `${svc.label}.plist`);

function sanitizeReleaseId(raw) {
  const id = String(raw ?? "").trim();
  if (!id || !SAFE_RELEASE_ID_RE.test(id) || id === "." || id === ".." || id.includes("..")) {
    throw new Error(`非法工作站 releaseId: "${raw}"`);
  }
  return id;
}

export function buildPlist(svc, opts = {}) {
  const wsHome = opts.workstationHome ?? WORKSTATION_HOME;
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const nodeBin = opts.nodeBin ?? NODE_BIN;
  const logDir = opts.logDir ?? LOG_DIR;
  const workingDir = svc.isolatedRelease ? path.join(wsHome, "current") : repoRoot;
  const envFile = path.join(svc.isolatedRelease ? wsHome : repoRoot, ".env.local");
  const args = [nodeBin, `--env-file-if-exists=${envFile}`, path.join(workingDir, svc.scriptRel)];
  const envEntries = { HOME, PATH: DAEMON_PATH_ENV, ...svc.env };
  const scheduleBlock = Array.isArray(svc.calendarIntervals)
    ? `<key>RunAtLoad</key><false/><key>KeepAlive</key><false/><key>StartCalendarInterval</key><array>${svc.calendarIntervals.map((it) => `<dict><key>Hour</key><integer>${it.Hour}</integer><key>Minute</key><integer>${it.Minute}</integer></dict>`).join("")}</array>`
    : `<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>5</integer>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${escXml(svc.label)}</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${escXml(a)}</string>`).join("")}</array>
  <key>WorkingDirectory</key><string>${escXml(workingDir)}</string>
  <key>EnvironmentVariables</key><dict>${Object.entries(envEntries).map(([k, v]) => `<key>${escXml(k)}</key><string>${escXml(v)}</string>`).join("")}</dict>
  ${scheduleBlock}
  <key>StandardOutPath</key><string>${escXml(path.join(logDir, `${svc.key}.out.log`))}</string>
  <key>StandardErrorPath</key><string>${escXml(path.join(logDir, `${svc.key}.err.log`))}</string>
</dict></plist>\n`;
}

function runLaunchctl(args, ignoreError = false) {
  try { return execFileSync("launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
  catch (err) { if (ignoreError) return ""; throw err; }
}

async function waitForHealth(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const res = await fetch(url, { signal: AbortSignal.timeout(1500) }); if (res.ok) return { ok: true, status: res.status }; } catch {}
    await new Promise((r) => setTimeout(r, 350));
  }
  return { ok: false, status: 0 };
}

function getLaunchdPid(label) {
  const m = /\bpid\s*=\s*(\d+)/.exec(runLaunchctl(["print", `gui/${UID}/${label}`], true));
  return m ? Number(m[1]) : null;
}

export function parseLsofPids(rawOutput) {
  const out = new Set();
  for (const token of String(rawOutput ?? "").split(/\s+/)) {
    const t = token.trim();
    if (/^\d+$/.test(t)) { const n = Number(t); if (Number.isSafeInteger(n) && n > 0) out.add(n); }
  }
  return [...out];
}

export function getListeningPidsOnPort(port) {
  try {
    return parseLsofPids(execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  } catch (err) {
    return err && typeof err === "object" && "code" in err && err.code === "ENOENT" ? null : [];
  }
}

const FIX_POWER_CMD = "sudo pmset -c sleep 0 disksleep 0";

export function evaluateHostPowerPolicy(pmsetRaw) {
  const raw = String(pmsetRaw ?? "");
  const sleepMatch = /^\s*sleep\s+(\d+)/m.exec(raw);
  const diskMatch = /^\s*disksleep\s+(\d+)/m.exec(raw);
  const sleepMin = sleepMatch ? Number(sleepMatch[1]) : null;
  const diskSleepMin = diskMatch ? Number(diskMatch[1]) : null;
  if (sleepMin === null) {
    return {
      ok: false, sleepMin, diskSleepMin,
      warning: "无法解析宿主机 Mac 休眠策略（pmset -g 未返回 sleep 字段），请确认已关闭自动休眠",
      fixCommand: FIX_POWER_CMD,
    };
  }
  const issues = [];
  if (sleepMin > 0) issues.push(`宿主机 Mac 设定 ${sleepMin} 分钟后自动休眠`);
  if (diskSleepMin !== null && diskSleepMin > 0) issues.push(`磁盘休眠 disksleep=${diskSleepMin} 分钟`);
  if (issues.length > 0) {
    return { ok: false, sleepMin, diskSleepMin, warning: `${issues.join("，")}，会中断无人值守发件与定时巡航`, fixCommand: FIX_POWER_CMD };
  }
  return { ok: true, sleepMin, diskSleepMin, warning: "", fixCommand: "" };
}

export function evaluateDaemonPortStatus({ launchdPid, listeningPids, httpOk, port }) {
  const pidList = Array.isArray(listeningPids) ? listeningPids : null;
  if (pidList && pidList.length > 0 && (launchdPid === null || !pidList.includes(launchdPid))) {
    const conflictPids = pidList.filter((p) => p !== launchdPid);
    return { state: "PORT_CONFLICT", conflictPids, warning: `端口 :${port} 当前由外部进程占用 (PID ${conflictPids.join(",")})，与 LaunchAgent PID (${launchdPid ?? "未运行"}) 不一致` };
  }
  if (httpOk && launchdPid !== null && (pidList === null || pidList.includes(launchdPid))) {
    return { state: "ONLINE", conflictPids: [], warning: "" };
  }
  return { state: "FAILED", conflictPids: [], warning: launchdPid === null ? "LaunchAgent 未运行" : "健康检查未通过或进程未监听目标端口" };
}

export function evaluateWorkstationDrainSafety({ statusPayload, walEntries, statusHttpOk = true, walError = null, allowOffline = false }) {
  if (walError) {
    return { ok: false, reason: `发件 WAL 读取或解析失败（Fail-Closed 拒切链）：${walError}` };
  }
  if (Array.isArray(walEntries)) {
    const pending = walEntries.filter((e) => e && typeof e === "object" && PENDING_WAL_STATUSES.has(e.status));
    if (pending.length > 0) {
      const states = [...new Set(pending.map((e) => e.status))].join(",");
      return { ok: false, reason: `存在 ${pending.length} 条未决发件 WAL 检查点（${states}），拒绝切换工作站软链` };
    }
  } else if (walEntries !== null && walEntries !== undefined) {
    return { ok: false, reason: "发件 WAL 结构非数组（Fail-Closed 拒切链）" };
  }
  if (!statusHttpOk) {
    if (allowOffline) return { ok: true, reason: "offline_and_wal_clean" };
    return { ok: false, reason: "无法确认工作站空闲状态（/api/workstation/status 不可达或鉴权失败），拒绝切换软链" };
  }
  const data = statusPayload && typeof statusPayload === "object"
    ? (statusPayload.data && typeof statusPayload.data === "object" ? statusPayload.data : statusPayload)
    : null;
  if (!data) {
    return { ok: false, reason: "/api/workstation/status 返回空载荷，拒绝切换软链" };
  }
  if (data.running === true) {
    return { ok: false, reason: "工作站引擎正在执行任务（running=true），请等待空闲后再切链" };
  }
  const runningQueued = Number(data.queue?.counts?.running ?? 0);
  if (runningQueued > 0) {
    return { ok: false, reason: `工作站队列尚有 ${runningQueued} 个 running 任务，请等待空闲后再切链` };
  }
  if (data.dispatchWalStuck && (!Array.isArray(data.dispatchWalStuck) || data.dispatchWalStuck.length > 0)) {
    return { ok: false, reason: "工作站处于 dispatchWalStuck 状态，拒绝自动切链" };
  }
  return { ok: true, reason: "idle_and_wal_clean" };
}

function readWalCheck(walPath) {
  if (!walPath || !fs.existsSync(walPath)) return { walEntries: [], walError: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(walPath, "utf8"));
    if (!Array.isArray(parsed)) return { walEntries: null, walError: "WAL 文件不是 JSON 数组" };
    return { walEntries: parsed, walError: null };
  } catch (err) {
    return { walEntries: null, walError: err instanceof Error ? err.message : String(err) };
  }
}

function readWorkstationToken(statePath, explicitToken) {
  if (typeof explicitToken === "string" && explicitToken.trim()) return explicitToken.trim();
  if (process.env.WXTZ_WORKSTATION_TOKEN?.trim()) return process.env.WXTZ_WORKSTATION_TOKEN.trim();
  if (statePath && fs.existsSync(statePath)) {
    try {
      const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (typeof st?.workstationToken === "string" && st.workstationToken.trim()) return st.workstationToken.trim();
    } catch {}
  }
  return "";
}

async function checkWorkstationDrain({ statePath, walPath, token, statusUrl, fetchFn = fetch, forceDrainCheck = false, portCheckFn = getListeningPidsOnPort }) {
  const wal = readWalCheck(walPath);
  if (wal.walError) return evaluateWorkstationDrainSafety({ walError: wal.walError, statusHttpOk: false });
  const earlyWal = evaluateWorkstationDrainSafety({ walEntries: wal.walEntries, statusHttpOk: true, statusPayload: { running: false } });
  if (!earlyWal.ok) return earlyWal;

  const authToken = readWorkstationToken(statePath, token);
  try {
    const headers = authToken ? { "X-Workstation-Token": authToken } : {};
    const res = await fetchFn(statusUrl, { headers, signal: AbortSignal.timeout(2500) });
    if (!res.ok) {
      return evaluateWorkstationDrainSafety({ walEntries: wal.walEntries, statusHttpOk: false, allowOffline: false });
    }
    const payload = await res.json();
    return evaluateWorkstationDrainSafety({ walEntries: wal.walEntries, statusHttpOk: true, statusPayload: payload });
  } catch (err) {
    const errCode = err && typeof err === "object"
      ? (err.code ?? (err.cause && typeof err.cause === "object" ? err.cause.code : undefined))
      : undefined;
    const isConnRefused = errCode === "ECONNREFUSED";
    const parsedPort = (() => { try { return Number(new URL(statusUrl).port) || null; } catch { return null; } })();
    const listening = parsedPort ? portCheckFn(parsedPort) : null;
    const definitelyOffline = isConnRefused && (!Array.isArray(listening) || listening.length === 0);
    return evaluateWorkstationDrainSafety({
      walEntries: wal.walEntries,
      statusHttpOk: false,
      allowOffline: !forceDrainCheck && definitelyOffline,
    });
  }
}

export function atomicSwitchSymlink(linkPath, targetDir) {
  const resolvedTarget = path.resolve(targetDir);
  if (!fs.existsSync(resolvedTarget)) throw new Error(`软链目标不存在：${resolvedTarget}`);
  if (fs.existsSync(linkPath) && !fs.lstatSync(linkPath).isSymbolicLink()) {
    throw new Error(`${linkPath} 已存在且不是软链，拒绝覆盖`);
  }
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  const tmpLink = `${linkPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.symlinkSync(resolvedTarget, tmpLink, "dir");
    fs.renameSync(tmpLink, linkPath);
  } catch (err) {
    try { if (fs.existsSync(tmpLink) || fs.lstatSync(tmpLink)) fs.unlinkSync(tmpLink); } catch {}
    throw err;
  }
  return { linkPath, targetDir: resolvedTarget };
}

function readCurrentLinkTarget(linkPath) {
  try {
    if (!fs.lstatSync(linkPath).isSymbolicLink()) return null;
    const raw = fs.readlinkSync(linkPath);
    return path.resolve(path.dirname(linkPath), raw);
  } catch {
    return null;
  }
}

function setReadOnlyRecursive(dir, readOnly) {
  if (!fs.existsSync(dir)) return;
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    for (const ent of fs.readdirSync(dir)) setReadOnlyRecursive(path.join(dir, ent), readOnly);
    return;
  }
  if (st.isFile()) {
    fs.chmodSync(dir, readOnly ? (st.mode & ~0o222) : (st.mode | 0o200));
  }
}

export const RELEASE_READY_MARKER = ".wxtz-release-ready";

export function isWorkstationReleaseReady(releaseDir) {
  if (!releaseDir || !fs.existsSync(path.join(releaseDir, RELEASE_READY_MARKER))) return false;
  const scopeDir = path.join(releaseDir, "node_modules", "@wxtz");
  try {
    if (!fs.statSync(scopeDir).isDirectory()) return false;
    const entries = fs.readdirSync(scopeDir);
    if (entries.length === 0) return false;
    const expected = ["shared", "workstation"].filter((pkg) => fs.existsSync(path.join(releaseDir, "packages", pkg)));
    const required = expected.length > 0 ? expected : entries;
    return required.every((name) => {
      const linkPath = path.join(scopeDir, name);
      try {
        return fs.lstatSync(linkPath).isSymbolicLink() && fs.existsSync(linkPath);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function forceRemoveWorktree(repoRoot, dir, runCmd) {
  setReadOnlyRecursive(path.join(dir, "packages"), false);
  setReadOnlyRecursive(path.join(dir, "scripts"), false);
  try {
    runCmd("git", ["worktree", "remove", "--force", dir], repoRoot);
  } catch {
    fs.rmSync(dir, { recursive: true, force: true });
    try {
      runCmd("git", ["worktree", "prune"], repoRoot);
    } catch {}
  }
}

function pruneOldWorkstationReleases({ repoRoot, releasesDir, protectedPaths, keep = 5, runCmd }) {
  if (!fs.existsSync(releasesDir)) return [];
  const entries = fs.readdirSync(releasesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const abs = path.resolve(releasesDir, d.name);
      return { name: d.name, abs, mtimeMs: fs.statSync(abs).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const keepSet = new Set(protectedPaths.filter(Boolean).map((p) => path.resolve(p)));
  for (const e of entries) {
    if (keepSet.size >= Math.max(2, keep)) break;
    keepSet.add(e.abs);
  }
  const pruned = [];
  for (const e of entries) {
    if (keepSet.has(e.abs)) continue;
    forceRemoveWorktree(repoRoot, e.abs, runCmd);
    pruned.push(e.name);
  }
  return pruned;
}

const defaultGitRunner = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

export async function deployWorkstationRelease(opts = {}) {
  const repoRoot = path.resolve(opts.repoRoot ?? REPO_ROOT);
  const wsHome = path.resolve(opts.workstationHome ?? WORKSTATION_HOME);
  const releasesDir = path.join(wsHome, "releases");
  const currentLink = path.join(wsHome, "current");
  const statePath = opts.statePath ?? path.join(wsHome, "workstation-state.json");
  const walPath = opts.walPath ?? `${statePath}.dispatch-wal.json`;
  const statusUrl = opts.statusUrl ?? SERVICES.workstation.statusUrl;
  const runCmd = opts.runCmd ?? defaultGitRunner;
  const nodeBin = opts.nodeBin ?? NODE_BIN;
  const ref = String(opts.ref ?? "HEAD").trim() || "HEAD";
  const dryRun = Boolean(opts.dryRun);
  const skipRestart = Boolean(opts.skipRestart);
  const keep = opts.keep ?? 5;

  const fullSha = String(runCmd("git", ["rev-parse", "--verify", `${ref}^{commit}`], repoRoot)).trim().toLowerCase();
  const shortSha = fullSha.slice(0, 7);
  const pkgVersion = opts.version ?? JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;
  const releaseId = sanitizeReleaseId(opts.releaseId ?? `${pkgVersion}-${shortSha}`);
  const releaseDir = path.join(releasesDir, releaseId);
  const previousTarget = readCurrentLinkTarget(currentLink);

  const previousLink = path.join(wsHome, "previous");
  const drain = await checkWorkstationDrain({
    statePath, walPath, token: opts.token, statusUrl,
    fetchFn: opts.fetchFn, forceDrainCheck: Boolean(opts.forceDrainCheck),
    ...(opts.portCheckFn ? { portCheckFn: opts.portCheckFn } : {}),
  });
  if (!drain.ok) {
    throw new Error(`WORKSTATION_NOT_DRAINED: ${drain.reason}`);
  }
  if (dryRun) {
    return { ok: true, dryRun: true, releaseId, gitSha: fullSha, releaseDir, currentLink, previousTarget, drain };
  }

  fs.mkdirSync(releasesDir, { recursive: true });
  const releaseExists = fs.existsSync(releaseDir);
  if (releaseExists && !isWorkstationReleaseReady(releaseDir)) {
    forceRemoveWorktree(repoRoot, releaseDir, runCmd);
  }
  if (!fs.existsSync(releaseDir)) {
    try {
      runCmd("git", ["worktree", "add", "--detach", releaseDir, fullSha], repoRoot);
      runCmd(nodeBin, [path.join(releaseDir, "scripts", "link-workspaces.mjs")], releaseDir);
      setReadOnlyRecursive(path.join(releaseDir, "packages"), true);
      setReadOnlyRecursive(path.join(releaseDir, "scripts"), true);
      fs.writeFileSync(
        path.join(releaseDir, RELEASE_READY_MARKER),
        `${JSON.stringify({ releaseId, gitSha: fullSha, readyAt: new Date().toISOString() })}\n`,
        "utf8",
      );
    } catch (err) {
      forceRemoveWorktree(repoRoot, releaseDir, runCmd);
      throw err;
    }
  }
  atomicSwitchSymlink(currentLink, releaseDir);
  if (previousTarget && path.resolve(previousTarget) !== path.resolve(releaseDir) && fs.existsSync(previousTarget)) {
    atomicSwitchSymlink(previousLink, previousTarget);
  }

  if (!skipRestart) {
    const restartFn = opts.restartFn ?? (() => cmdRestart([SERVICES.workstation]));
    try {
      await restartFn(releaseDir);
    } catch (err) {
      if (previousTarget && fs.existsSync(previousTarget)) {
        atomicSwitchSymlink(currentLink, previousTarget);
        try { await restartFn(previousTarget); } catch {}
      }
      throw err;
    }
  }
  const pruned = pruneOldWorkstationReleases({ repoRoot, releasesDir, protectedPaths: [releaseDir, previousTarget], keep, runCmd });
  return { ok: true, dryRun: false, releaseId, gitSha: fullSha, releaseDir, currentLink, previousTarget, pruned, drain };
}

export async function rollbackWorkstationRelease(opts = {}) {
  const wsHome = path.resolve(opts.workstationHome ?? WORKSTATION_HOME);
  const releasesDir = path.join(wsHome, "releases");
  const currentLink = path.join(wsHome, "current");
  const statePath = opts.statePath ?? path.join(wsHome, "workstation-state.json");
  const walPath = opts.walPath ?? `${statePath}.dispatch-wal.json`;
  const statusUrl = opts.statusUrl ?? SERVICES.workstation.statusUrl;
  const previousLink = path.join(wsHome, "previous");
  const previousTarget = readCurrentLinkTarget(currentLink);

  let targetReleaseId = opts.to ? sanitizeReleaseId(opts.to) : "";
  if (!targetReleaseId) {
    const recordedPrev = readCurrentLinkTarget(previousLink);
    if (!recordedPrev || recordedPrev === previousTarget || !fs.existsSync(recordedPrev)) {
      throw new Error(`未记录可回滚的 previous 工作站快照（请显式传 --to <releaseId>）：${previousLink}`);
    }
    targetReleaseId = sanitizeReleaseId(path.basename(recordedPrev));
  }
  const targetDir = path.join(releasesDir, targetReleaseId);
  if (!fs.existsSync(targetDir)) throw new Error(`目标工作站快照不存在：${targetDir}`);

  const drain = await checkWorkstationDrain({
    statePath, walPath, token: opts.token, statusUrl,
    fetchFn: opts.fetchFn, forceDrainCheck: Boolean(opts.forceDrainCheck),
    ...(opts.portCheckFn ? { portCheckFn: opts.portCheckFn } : {}),
  });
  if (!drain.ok) throw new Error(`WORKSTATION_NOT_DRAINED: ${drain.reason}`);
  if (opts.dryRun) {
    return { ok: true, dryRun: true, releaseId: targetReleaseId, targetDir, currentLink, previousTarget, drain };
  }

  atomicSwitchSymlink(currentLink, targetDir);
  if (!opts.skipRestart) {
    const restartFn = opts.restartFn ?? (() => cmdRestart([SERVICES.workstation]));
    try {
      await restartFn(targetDir);
    } catch (err) {
      if (previousTarget && fs.existsSync(previousTarget)) {
        atomicSwitchSymlink(currentLink, previousTarget);
        try { await restartFn(previousTarget); } catch {}
      }
      throw err;
    }
  }
  if (!opts.to && fs.existsSync(previousLink)) {
    try { fs.unlinkSync(previousLink); } catch {}
  }
  return { ok: true, dryRun: false, releaseId: targetReleaseId, targetDir, currentLink, previousTarget, drain };
}

export function selectTargets(raw, action = "status", opts = {}) {
  const warn = opts.warn ?? console.warn;
  if (!raw || raw === "all") {
    if (action === "status" || action === "uninstall") {
      return [SERVICES.workstation, SERVICES.admin, SERVICES.sentinel];
    }
    warn(`[daemon] WARNING: "${action} all" 默认跳过可选定时任务 sentinel（避免未配置备店或非计划时段触发探测）；如需操作请显式执行 "${action} sentinel"`);
    return [SERVICES.workstation, SERVICES.admin];
  }
  if (raw === "workstation" || raw === "admin" || raw === "sentinel") return [SERVICES[raw]];
  throw new Error(`未知目标 "${raw}"，可选：all | workstation | admin | sentinel`);
}

async function verifyServiceOnline(svc, verb, suffix = "") {
  if (!svc.healthUrl) {
    console.log(`[daemon] ${verb}${svc.title} -> SCHEDULED (StartCalendarInterval 07:30/19:30 CST${suffix})`);
    return;
  }
  const probe = await waitForHealth(svc.healthUrl, 12_000);
  const pid = getLaunchdPid(svc.label), listeningPids = getListeningPidsOnPort(svc.port);
  const evalRes = evaluateDaemonPortStatus({ launchdPid: pid, listeningPids, httpOk: probe.ok, port: svc.port });
  const portPids = Array.isArray(listeningPids) ? (listeningPids.join(",") || "-") : "n/a";
  console.log(`[daemon] ${verb}${svc.title} -> ${evalRes.state} (HTTP ${probe.status}, LaunchAgent PID ${pid ?? "-"}, port :${svc.port} PID ${portPids}${suffix})`);
  if (evalRes.state === "PORT_CONFLICT") throw new Error(`${svc.title} 发生端口冲突 (${evalRes.warning})`);
  if (evalRes.state !== "ONLINE") throw new Error(`${svc.title} 健康检查未通过，请查看 ${path.join(LOG_DIR, `${svc.key}.err.log`)}`);
}

async function waitForServiceStopped(svc, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pid = getLaunchdPid(svc.label);
    const listening = svc.port ? getListeningPidsOnPort(svc.port) : [];
    const portFree = listening === null || listening.length === 0;
    if (pid === null && portFree) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return getLaunchdPid(svc.label) === null;
}

async function cmdInstall(targets) {
  if (process.platform !== "darwin") throw new Error("当前脚本仅支持 macOS LaunchAgent。");
  const [major, minor] = String(process.versions.node || "0.0").split(".").map(Number);
  if (!(major > 22 || (major === 22 && minor >= 9))) {
    throw new Error(`需要 Node >= 22.9.0 才能安装后台守护进程（当前 v${process.versions.node}，可执行文件 ${NODE_BIN}）。`);
  }
  fs.mkdirSync(LAUNCH_AGENTS_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
  for (const svc of targets) {
    if (svc.isolatedRelease) {
      const repoEnvFile = path.join(REPO_ROOT, ".env.local");
      const wsEnvFile = path.join(WORKSTATION_HOME, ".env.local");
      if (!fs.existsSync(wsEnvFile) && fs.existsSync(repoEnvFile)) {
        fs.mkdirSync(WORKSTATION_HOME, { recursive: true });
        fs.copyFileSync(repoEnvFile, wsEnvFile);
        fs.chmodSync(wsEnvFile, 0o600);
      }
      if (!readCurrentLinkTarget(WORKSTATION_CURRENT_LINK)) {
        await deployWorkstationRelease({ skipRestart: true });
      }
    } else {
      execFileSync(NODE_BIN, [path.join(REPO_ROOT, "scripts", "link-workspaces.mjs")], { stdio: "inherit" });
    }
    const p = plistPathFor(svc);
    runLaunchctl(["bootout", `gui/${UID}/${svc.label}`], true);
    await waitForServiceStopped(svc, 5_000);
    fs.writeFileSync(p, buildPlist(svc), "utf8");
    runLaunchctl(["bootstrap", `gui/${UID}`, p]);
    await verifyServiceOnline(svc, "", `, plist: ${p}`);
  }
}

async function cmdRestart(targets) {
  for (const svc of targets) {
    const p = plistPathFor(svc);
    if (!fs.existsSync(p)) throw new Error(`${svc.title} 尚未安装 (${p})，请先执行 node scripts/manage-daemons.mjs install`);
    const printOut = runLaunchctl(["print", `gui/${UID}/${svc.label}`], true);
    const isLoaded = /\b(?:state|pid|path)\s*=/.test(printOut);
    const oldPid = getLaunchdPid(svc.label);
    if (!isLoaded) runLaunchctl(["bootstrap", `gui/${UID}`, p]);
    else runLaunchctl(["kickstart", "-k", `gui/${UID}/${svc.label}`]);
    if (oldPid) {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const curPid = getLaunchdPid(svc.label);
        const portPids = getListeningPidsOnPort(svc.port);
        if (curPid !== oldPid && !(Array.isArray(portPids) && portPids.includes(oldPid))) break;
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    await verifyServiceOnline(svc, "restarted ");
  }
}

async function cmdStatus(targets) {
  for (const svc of targets) {
    const installed = fs.existsSync(plistPathFor(svc)), pid = getLaunchdPid(svc.label);
    if (!svc.healthUrl) {
      const loaded = /\b(?:state|pid|path)\s*=/.test(runLaunchctl(["print", `gui/${UID}/${svc.label}`], true));
      console.log(`[daemon] ${svc.label} | ${svc.title} | state=${loaded ? "SCHEDULED" : "UNLOADED"} | plist=${installed ? "yes" : "no"} | launchdPid=${pid ?? "idle"}`);
      continue;
    }
    const listeningPids = getListeningPidsOnPort(svc.port);
    let httpStatus = 0;
    try { httpStatus = (await fetch(svc.healthUrl, { signal: AbortSignal.timeout(1500) })).status; } catch {}
    const evalRes = evaluateDaemonPortStatus({ launchdPid: pid, listeningPids, httpOk: httpStatus >= 200 && httpStatus < 400, port: svc.port });
    const currentInfo = svc.isolatedRelease ? ` | current=${readCurrentLinkTarget(WORKSTATION_CURRENT_LINK) ?? "unset"}` : "";
    console.log(`[daemon] ${svc.label} | ${svc.title} | state=${evalRes.state} | plist=${installed ? "yes" : "no"} | launchdPid=${pid ?? "stopped"} | portPids=${Array.isArray(listeningPids) ? (listeningPids.join(",") || "none") : "n/a"} | http=${httpStatus || "down"}${currentInfo}`);
    if (evalRes.state === "PORT_CONFLICT") console.warn(`[daemon] WARNING ${svc.label}: ${evalRes.warning}`);
  }
  if (process.platform === "darwin") {
    try {
      const power = evaluateHostPowerPolicy(execFileSync("pmset", ["-g"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
      console.log(`[daemon] host power policy: sleep=${power.sleepMin ?? "unknown"}m | disksleep=${power.diskSleepMin ?? "unknown"}m | status=${power.ok ? "OK" : "SLEEP_RISK"}`);
      if (!power.ok) {
        console.warn(`[daemon] WARNING ${power.warning}`);
        console.warn(`[daemon] FIX: ${power.fixCommand}`);
      }
    } catch (err) {
      console.log(`[daemon] host power policy: unavailable (${err instanceof Error ? err.message : String(err)})`);
    }
  }
}

async function cmdUninstall(targets) {
  for (const svc of targets) {
    const p = plistPathFor(svc);
    runLaunchctl(["bootout", `gui/${UID}/${svc.label}`], true);
    await waitForServiceStopped(svc, 5_000);
    if (fs.existsSync(p)) fs.unlinkSync(p);
    console.log(`[daemon] uninstalled ${svc.label} (${svc.title})`);
  }
}

function requireFlagValue(args, idx, flag) {
  const next = args[idx + 1];
  if (!next || next.startsWith("--")) throw new Error(`参数 ${flag} 缺少有效值`);
  return next;
}

function parseReleaseFlags(args) {
  const out = { ref: "HEAD", releaseId: undefined, to: undefined, dryRun: false, skipRestart: false, keep: 5, forceDrainCheck: false };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--skip-restart") out.skipRestart = true;
    else if (a === "--force-drain-check") out.forceDrainCheck = true;
    else if (a === "--ref") { out.ref = requireFlagValue(args, i, a); i += 1; }
    else if (a === "--release-id") { out.releaseId = requireFlagValue(args, i, a); i += 1; }
    else if (a === "--to") { out.to = requireFlagValue(args, i, a); i += 1; }
    else if (a === "--keep") {
      const rawKeep = requireFlagValue(args, i, a);
      const n = Number(rawKeep);
      if (!Number.isInteger(n) || n < 1) throw new Error(`无效的 --keep 值: "${rawKeep}"（须为 >= 1 的整数）`);
      out.keep = n;
      i += 1;
    } else throw new Error(`未知参数: ${a}`);
  }
  return out;
}

if ((process.argv[1] ? path.resolve(process.argv[1]) : "") === fileURLToPath(import.meta.url)) {
  const [action = "status", ...rest] = process.argv.slice(2);
  if (action === "deploy-release") {
    console.log(JSON.stringify(await deployWorkstationRelease(parseReleaseFlags(rest)), null, 2));
  } else if (action === "rollback-release") {
    console.log(JSON.stringify(await rollbackWorkstationRelease(parseReleaseFlags(rest)), null, 2));
  } else if (action === "install" || action === "restart" || action === "status" || action === "uninstall") {
    const targets = selectTargets(rest[0] ?? "all", action);
    if (action === "install") await cmdInstall(targets);
    else if (action === "restart") await cmdRestart(targets);
    else if (action === "status") await cmdStatus(targets);
    else await cmdUninstall(targets);
  } else {
    console.error("Usage: node scripts/manage-daemons.mjs <install|restart|status|uninstall|deploy-release|rollback-release> [all|workstation|admin|sentinel]");
    process.exit(1);
  }
}

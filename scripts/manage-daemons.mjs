#!/usr/bin/env node
/**
 * macOS LaunchAgent manager for wxtz-workstation (:3881) and local admin dev (:3880).
 * Usage: node scripts/manage-daemons.mjs <install|restart|status|uninstall> [all|workstation|admin]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = os.homedir();
const LAUNCH_AGENTS_DIR = path.join(HOME, "Library", "LaunchAgents");
const LOG_DIR = path.join(HOME, ".wxtz-workstation", "logs");
const NODE_BIN = process.execPath;
const UID = typeof process.getuid === "function" ? process.getuid() : Number(execFileSync("id", ["-u"], { encoding: "utf8" }).trim());
const DAEMON_PATH_ENV = [path.dirname(NODE_BIN), path.join(HOME, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");

const SERVICES = {
  workstation: {
    key: "workstation", label: "com.wxtz.workstation", title: "自动寄件助手工作站 (:3881)",
    port: 3881, scriptRel: "packages/workstation/src/server.ts", healthUrl: "http://127.0.0.1:3881/health",
    env: { WXTZ_WORKSTATION_HOST: "127.0.0.1", WXTZ_WORKSTATION_PORT: "3881" },
  },
  admin: {
    key: "admin", label: "com.wxtz.admin-dev", title: "本地网页运营总控台 (:3880)",
    port: 3880, scriptRel: "scripts/dev-server.ts", healthUrl: "http://127.0.0.1:3880/",
    env: { WXTZ_DEV_HOST: process.env.WXTZ_DEV_HOST?.trim() || "127.0.0.1", WXTZ_DEV_AUTO_CRON: "1" },
  },
  sentinel: {
    key: "sentinel", label: "com.wxtz.flever-sentinel", title: "备店 flever 只读漂移哨兵 (07:30/19:30)",
    port: null, scriptRel: "scripts/flever-drift-sentinel.mjs", healthUrl: null,
    calendarIntervals: [{ Hour: 7, Minute: 30 }, { Hour: 19, Minute: 30 }],
    env: {},
  },
};

const escXml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const plistPathFor = (svc) => path.join(LAUNCH_AGENTS_DIR, `${svc.label}.plist`);

function buildPlist(svc) {
  const args = [NODE_BIN, "--env-file-if-exists=.env.local", path.join(REPO_ROOT, svc.scriptRel)];
  const envEntries = { HOME, PATH: DAEMON_PATH_ENV, ...svc.env };
  const scheduleBlock = Array.isArray(svc.calendarIntervals)
    ? `<key>RunAtLoad</key><false/><key>KeepAlive</key><false/><key>StartCalendarInterval</key><array>${svc.calendarIntervals.map((it) => `<dict><key>Hour</key><integer>${it.Hour}</integer><key>Minute</key><integer>${it.Minute}</integer></dict>`).join("")}</array>`
    : `<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>5</integer>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${escXml(svc.label)}</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${escXml(a)}</string>`).join("")}</array>
  <key>WorkingDirectory</key><string>${escXml(REPO_ROOT)}</string>
  <key>EnvironmentVariables</key><dict>${Object.entries(envEntries).map(([k, v]) => `<key>${escXml(k)}</key><string>${escXml(v)}</string>`).join("")}</dict>
  ${scheduleBlock}
  <key>StandardOutPath</key><string>${escXml(path.join(LOG_DIR, `${svc.key}.out.log`))}</string>
  <key>StandardErrorPath</key><string>${escXml(path.join(LOG_DIR, `${svc.key}.err.log`))}</string>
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
      ok: false,
      sleepMin,
      diskSleepMin,
      warning: "无法解析宿主机 Mac 休眠策略（pmset -g 未返回 sleep 字段），请确认已关闭自动休眠",
      fixCommand: FIX_POWER_CMD,
    };
  }
  const issues = [];
  if (sleepMin > 0) {
    issues.push(`宿主机 Mac 设定 ${sleepMin} 分钟后自动休眠`);
  }
  if (diskSleepMin !== null && diskSleepMin > 0) {
    issues.push(`磁盘休眠 disksleep=${diskSleepMin} 分钟`);
  }
  if (issues.length > 0) {
    return {
      ok: false,
      sleepMin,
      diskSleepMin,
      warning: `${issues.join("，")}，会中断无人值守发件与定时巡航`,
      fixCommand: FIX_POWER_CMD,
    };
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

function selectTargets(raw, action = "status") {
  if (!raw || raw === "all") {
    return action === "status" || action === "uninstall"
      ? [SERVICES.workstation, SERVICES.admin, SERVICES.sentinel]
      : [SERVICES.workstation, SERVICES.admin];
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
  execFileSync(NODE_BIN, [path.join(REPO_ROOT, "scripts", "link-workspaces.mjs")], { stdio: "inherit" });
  fs.mkdirSync(LAUNCH_AGENTS_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
  for (const svc of targets) {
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
    if (!isLoaded) {
      runLaunchctl(["bootstrap", `gui/${UID}`, p]);
    } else {
      runLaunchctl(["kickstart", "-k", `gui/${UID}/${svc.label}`]);
    }
    if (oldPid) {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const curPid = getLaunchdPid(svc.label);
        const portPids = getListeningPidsOnPort(svc.port);
        const oldStillListening = Array.isArray(portPids) && portPids.includes(oldPid);
        if (curPid !== oldPid && !oldStillListening) break;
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
      const printOut = runLaunchctl(["print", `gui/${UID}/${svc.label}`], true);
      const loaded = /\b(?:state|pid|path)\s*=/.test(printOut);
      console.log(`[daemon] ${svc.label} | ${svc.title} | state=${loaded ? "SCHEDULED" : "UNLOADED"} | plist=${installed ? "yes" : "no"} | launchdPid=${pid ?? "idle"}`);
      continue;
    }
    const listeningPids = getListeningPidsOnPort(svc.port);
    let httpStatus = 0;
    try { httpStatus = (await fetch(svc.healthUrl, { signal: AbortSignal.timeout(1500) })).status; } catch {}
    const evalRes = evaluateDaemonPortStatus({ launchdPid: pid, listeningPids, httpOk: httpStatus >= 200 && httpStatus < 400, port: svc.port });
    console.log(`[daemon] ${svc.label} | ${svc.title} | state=${evalRes.state} | plist=${installed ? "yes" : "no"} | launchdPid=${pid ?? "stopped"} | portPids=${Array.isArray(listeningPids) ? (listeningPids.join(",") || "none") : "n/a"} | http=${httpStatus || "down"}`);
    if (evalRes.state === "PORT_CONFLICT") console.warn(`[daemon] WARNING ${svc.label}: ${evalRes.warning}`);
  }
  if (process.platform === "darwin") {
    try {
      const pmsetRaw = execFileSync("pmset", ["-g"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      const power = evaluateHostPowerPolicy(pmsetRaw);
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

if ((process.argv[1] ? path.resolve(process.argv[1]) : "") === fileURLToPath(import.meta.url)) {
  const [action = "status", targetArg = "all"] = process.argv.slice(2);
  const targets = selectTargets(targetArg, action);
  if (action === "install") await cmdInstall(targets);
  else if (action === "restart") await cmdRestart(targets);
  else if (action === "status") await cmdStatus(targets);
  else if (action === "uninstall") await cmdUninstall(targets);
  else { console.error("Usage: node scripts/manage-daemons.mjs <install|restart|status|uninstall> [all|workstation|admin|sentinel]"); process.exit(1); }
}

#!/usr/bin/env node
/**
 * macOS LaunchAgent manager for keeping wxtz-workstation (:3881) and local admin dev (:3880)
 * running persistently across terminal closes, IDE restarts, crashes, and reboots.
 *
 * Usage:
 *   node scripts/manage-daemons.mjs install [all|workstation|admin]
 *   node scripts/manage-daemons.mjs restart [all|workstation|admin]
 *   node scripts/manage-daemons.mjs status
 *   node scripts/manage-daemons.mjs uninstall [all|workstation|admin]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const HOME = os.homedir();
const LAUNCH_AGENTS_DIR = path.join(HOME, "Library", "LaunchAgents");
const LOG_DIR = path.join(HOME, ".wxtz-workstation", "logs");
const NODE_BIN = process.execPath;
const NODE_BIN_DIR = path.dirname(NODE_BIN);
const UID = typeof process.getuid === "function" ? process.getuid() : Number(execFileSync("id", ["-u"], { encoding: "utf8" }).trim());

const DAEMON_PATH_ENV = [
  NODE_BIN_DIR,
  path.join(HOME, ".local", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
].join(":");

const SERVICES = {
  workstation: {
    key: "workstation",
    label: "com.wxtz.workstation",
    title: "自动寄件助手工作站 (:3881)",
    port: 3881,
    scriptRel: "packages/workstation/src/server.ts",
    healthUrl: "http://127.0.0.1:3881/health",
    env: {
      WXTZ_WORKSTATION_HOST: "127.0.0.1",
      WXTZ_WORKSTATION_PORT: "3881",
    },
  },
  admin: {
    key: "admin",
    label: "com.wxtz.admin-dev",
    title: "本地网页运营总控台 (:3880)",
    port: 3880,
    scriptRel: "scripts/dev-server.ts",
    healthUrl: "http://127.0.0.1:3880/",
    env: {
      WXTZ_DEV_HOST: process.env.WXTZ_DEV_HOST?.trim() || "127.0.0.1",
    },
  },
};

function escXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildPlist(svc) {
  const args = [
    NODE_BIN,
    "--env-file-if-exists=.env.local",
    path.join(REPO_ROOT, svc.scriptRel),
  ];
  const envEntries = {
    HOME,
    PATH: DAEMON_PATH_ENV,
    ...svc.env,
  };
  const outLog = path.join(LOG_DIR, `${svc.key}.out.log`);
  const errLog = path.join(LOG_DIR, `${svc.key}.err.log`);

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escXml(svc.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${escXml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key>
  <string>${escXml(REPO_ROOT)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(envEntries)
  .map(([k, v]) => `    <key>${escXml(k)}</key>\n    <string>${escXml(v)}</string>`)
  .join("\n")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${escXml(outLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escXml(errLog)}</string>
</dict>
</plist>
`;
}

function plistPathFor(svc) {
  return path.join(LAUNCH_AGENTS_DIR, `${svc.label}.plist`);
}

function runLaunchctl(args, ignoreError = false) {
  try {
    return execFileSync("launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    if (ignoreError) return "";
    throw err;
  }
}

async function waitForHealth(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return { ok: true, status: res.status };
    } catch {}
    await new Promise((r) => setTimeout(r, 350));
  }
  return { ok: false, status: 0 };
}

function getLaunchdPid(label) {
  const out = runLaunchctl(["print", `gui/${UID}/${label}`], true);
  const m = /\bpid\s*=\s*(\d+)/.exec(out);
  return m ? Number(m[1]) : null;
}

export function parseLsofPids(rawOutput) {
  const out = new Set();
  for (const token of String(rawOutput ?? "").split(/\s+/)) {
    const t = token.trim();
    if (/^\d+$/.test(t)) {
      const n = Number(t);
      if (Number.isSafeInteger(n) && n > 0) out.add(n);
    }
  }
  return [...out];
}

export function getListeningPidsOnPort(port) {
  try {
    const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parseLsofPids(out);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return null;
    }
    return [];
  }
}

export function evaluateDaemonPortStatus({ launchdPid, listeningPids, httpOk, port }) {
  const pidList = Array.isArray(listeningPids) ? listeningPids : null;
  if (pidList && pidList.length > 0) {
    if (launchdPid === null || !pidList.includes(launchdPid)) {
      const conflictPids = pidList.filter((p) => p !== launchdPid);
      return {
        state: "PORT_CONFLICT",
        conflictPids,
        warning: `端口 :${port} 当前由外部进程占用 (PID ${conflictPids.join(",")})，与 LaunchAgent PID (${launchdPid ?? "未运行"}) 不一致`,
      };
    }
  }
  if (httpOk && launchdPid !== null && (pidList === null || pidList.includes(launchdPid))) {
    return { state: "ONLINE", conflictPids: [], warning: "" };
  }
  return {
    state: "FAILED",
    conflictPids: [],
    warning: launchdPid === null ? "LaunchAgent 未运行" : "健康检查未通过或进程未监听目标端口",
  };
}

function selectTargets(raw) {
  if (!raw || raw === "all") return [SERVICES.workstation, SERVICES.admin];
  if (raw === "workstation") return [SERVICES.workstation];
  if (raw === "admin") return [SERVICES.admin];
  throw new Error(`未知目标 "${raw}"，可选：all | workstation | admin`);
}

async function cmdInstall(targets) {
  if (process.platform !== "darwin") {
    throw new Error("当前脚本仅支持 macOS LaunchAgent。");
  }
  execFileSync(NODE_BIN, [path.join(REPO_ROOT, "scripts", "link-workspaces.mjs")], { stdio: "inherit" });
  fs.mkdirSync(LAUNCH_AGENTS_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });

  for (const svc of targets) {
    const p = plistPathFor(svc);
    runLaunchctl(["bootout", `gui/${UID}/${svc.label}`], true);
    fs.writeFileSync(p, buildPlist(svc), "utf8");
    runLaunchctl(["bootstrap", `gui/${UID}`, p]);
    runLaunchctl(["kickstart", "-k", `gui/${UID}/${svc.label}`], true);
    const probe = await waitForHealth(svc.healthUrl, 12_000);
    const pid = getLaunchdPid(svc.label);
    const listeningPids = getListeningPidsOnPort(svc.port);
    const evalRes = evaluateDaemonPortStatus({ launchdPid: pid, listeningPids, httpOk: probe.ok, port: svc.port });
    console.log(
      `[daemon] ${svc.title} -> ${evalRes.state} (HTTP ${probe.status}, LaunchAgent PID ${pid ?? "-"}, port :${svc.port} PID ${Array.isArray(listeningPids) ? (listeningPids.join(",") || "-") : "n/a"}, plist: ${p})`,
    );
    if (evalRes.state === "PORT_CONFLICT") {
      throw new Error(`${svc.title} 发生端口冲突 (${evalRes.warning})，请先结束占用进程后重试`);
    }
    if (evalRes.state !== "ONLINE") {
      throw new Error(`${svc.title} 启动后健康检查未通过，请查看 ${path.join(LOG_DIR, `${svc.key}.err.log`)}`);
    }
  }
}

async function cmdRestart(targets) {
  for (const svc of targets) {
    const p = plistPathFor(svc);
    if (!fs.existsSync(p)) {
      throw new Error(`${svc.title} 尚未安装 (${p})，请先执行 node scripts/manage-daemons.mjs install`);
    }
    runLaunchctl(["kickstart", "-k", `gui/${UID}/${svc.label}`]);
    const probe = await waitForHealth(svc.healthUrl, 12_000);
    const pid = getLaunchdPid(svc.label);
    const listeningPids = getListeningPidsOnPort(svc.port);
    const evalRes = evaluateDaemonPortStatus({ launchdPid: pid, listeningPids, httpOk: probe.ok, port: svc.port });
    console.log(
      `[daemon] restarted ${svc.title} -> ${evalRes.state} (HTTP ${probe.status}, LaunchAgent PID ${pid ?? "-"}, port :${svc.port} PID ${Array.isArray(listeningPids) ? (listeningPids.join(",") || "-") : "n/a"})`,
    );
    if (evalRes.state === "PORT_CONFLICT") {
      throw new Error(`${svc.title} 发生端口冲突 (${evalRes.warning})`);
    }
    if (evalRes.state !== "ONLINE") {
      throw new Error(`${svc.title} 重启后健康检查未通过，请查看 ${path.join(LOG_DIR, `${svc.key}.err.log`)}`);
    }
  }
}

async function cmdStatus(targets) {
  for (const svc of targets) {
    const p = plistPathFor(svc);
    const installed = fs.existsSync(p);
    const pid = getLaunchdPid(svc.label);
    const listeningPids = getListeningPidsOnPort(svc.port);
    let httpStatus = 0;
    try {
      const res = await fetch(svc.healthUrl, { signal: AbortSignal.timeout(1500) });
      httpStatus = res.status;
    } catch {}
    const evalRes = evaluateDaemonPortStatus({
      launchdPid: pid,
      listeningPids,
      httpOk: httpStatus >= 200 && httpStatus < 400,
      port: svc.port,
    });
    console.log(
      `[daemon] ${svc.label} | ${svc.title} | state=${evalRes.state} | plist=${installed ? "yes" : "no"} | launchdPid=${pid ?? "stopped"} | portPids=${Array.isArray(listeningPids) ? (listeningPids.join(",") || "none") : "n/a"} | http=${httpStatus || "down"}`,
    );
    if (evalRes.state === "PORT_CONFLICT") {
      console.warn(`[daemon] WARNING ${svc.label}: ${evalRes.warning}`);
    }
  }
}

function cmdUninstall(targets) {
  for (const svc of targets) {
    const p = plistPathFor(svc);
    runLaunchctl(["bootout", `gui/${UID}/${svc.label}`], true);
    if (fs.existsSync(p)) fs.unlinkSync(p);
    console.log(`[daemon] uninstalled ${svc.label} (${svc.title})`);
  }
}

function isDirectEntry() {
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
  return entry === fileURLToPath(import.meta.url);
}

if (isDirectEntry()) {
  const [action = "status", targetArg = "all"] = process.argv.slice(2);
  const targets = selectTargets(targetArg);

  if (action === "install") await cmdInstall(targets);
  else if (action === "restart") await cmdRestart(targets);
  else if (action === "status") await cmdStatus(targets);
  else if (action === "uninstall") cmdUninstall(targets);
  else {
    console.error("Usage: node scripts/manage-daemons.mjs <install|restart|status|uninstall> [all|workstation|admin]");
    process.exit(1);
  }
}

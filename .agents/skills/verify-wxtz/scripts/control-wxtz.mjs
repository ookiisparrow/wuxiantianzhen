#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../..");
const SERVER_SCRIPT = path.join(REPO_ROOT, "scripts/dev-server.ts");
const WORKSTATION_SCRIPT = path.join(REPO_ROOT, "packages/workstation/src/server.ts");
const INTERNAL_KEY = "wxtz-dev-internal";
const DEFAULT_WORKSTATION_URL = "http://127.0.0.1:3881";

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur.startsWith("--")) {
      const key = cur.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out[key] = next;
        i++;
      } else {
        out[key] = "true";
      }
    } else {
      out._.push(cur);
    }
  }
  return out;
}

export function getRunPaths(runId) {
  if (!runId || !/^[a-zA-Z0-9_-]+$/.test(runId)) {
    throw new Error("Pass a valid --run-id <alphanumeric-id>");
  }
  const dataDir = path.join("/tmp", `wxtz-verify-${runId}`);
  const wsDir = path.join("/tmp", `wxtz-verify-${runId}-ws`);
  return {
    dataDir,
    instanceFile: path.join(dataDir, "instance.json"),
    dbFile: path.join(dataDir, "db.json"),
    logFile: path.join(dataDir, "server.log"),
    wsDir,
    wsInstanceFile: path.join(wsDir, "ws.json"),
    wsStateFile: path.join(wsDir, "workstation-state.json"),
    wsQueueFile: path.join(wsDir, "workstation-state.json.queue.json"),
    wsWalFile: path.join(wsDir, "workstation-state.json.dispatch-wal.json"),
    wsLogFile: path.join(wsDir, "workstation.log"),
    artifactsDir: path.join(REPO_ROOT, ".verify-artifacts", runId),
  };
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function killPidOrGroup(pid, signal = "SIGTERM", killFn = process.kill.bind(process)) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(-pid, signal);
    return true;
  } catch (err) {
    if (err?.code === "ESRCH" || err?.code === "EPERM" || err?.code === "EINVAL") {
      try {
        killFn(pid, signal);
        return true;
      } catch (innerErr) {
        if (innerErr?.code === "ESRCH") return false;
        throw innerErr;
      }
    }
    throw err;
  }
}

export async function terminateProcessGroup(pid, opts = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { killed: false, forced: false };
  const graceMs = opts.graceMs ?? 3000;
  const pollMs = opts.pollMs ?? 80;
  const aliveFn = opts.isPidAliveFn ?? isPidAlive;
  const killFn = opts.killFn ?? process.kill.bind(process);
  if (!aliveFn(pid)) return { killed: false, forced: false };

  if (!killPidOrGroup(pid, "SIGTERM", killFn)) return { killed: false, forced: false };
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && aliveFn(pid)) {
    await sleep(pollMs);
  }
  let forced = false;
  if (aliveFn(pid)) {
    forced = true;
    killPidOrGroup(pid, "SIGKILL", killFn);
    const killDeadline = Date.now() + 1000;
    while (Date.now() < killDeadline && aliveFn(pid)) {
      await sleep(40);
    }
  }
  return { killed: true, forced };
}

function pickEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error("Failed to allocate ephemeral port"))));
    });
  });
}

function currentGitHead() {
  try {
    return execSync("git rev-parse --short HEAD", { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function linkWorkspacesIfNeeded(skip) {
  if (skip) return;
  execSync(`"${process.execPath}" "${path.join(REPO_ROOT, "scripts/link-workspaces.mjs")}"`, {
    cwd: REPO_ROOT,
    stdio: "ignore",
  });
}

async function spawnDetachedAndWait({
  label,
  scriptPath,
  scriptArgs,
  logFile,
  cwd,
  env,
  timeoutMs,
  pollMs,
  terminateGraceMs,
  probeFn,
}) {
  const outFd = fs.openSync(logFile, "a");
  let child;
  try {
    child = spawn(process.execPath, [scriptPath, ...scriptArgs], {
      cwd,
      detached: true,
      stdio: ["ignore", outFd, outFd],
      ...(env ? { env } : {}),
    });
  } finally {
    fs.closeSync(outFd);
  }

  const spawnedPid = child.pid ?? null;
  let spawnError = null;
  let earlyExit = null;
  child.once("error", (err) => { spawnError = err; });
  child.once("exit", (code, signal) => { earlyExit = { code, signal }; });
  child.unref();

  let ready = false;
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (earlyExit) {
        const logs = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
        throw new Error(`${label} exited early (code=${earlyExit.code}, signal=${earlyExit.signal}).\n${logs}`);
      }
      const result = await probeFn();
      if (result) {
        ready = true;
        return { pid: spawnedPid, result };
      }
      await sleep(pollMs);
    }
    const logs = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
    throw new Error(`Timed out waiting for ${label} to become ready.\n${logs}`);
  } finally {
    if (!ready && spawnedPid) {
      await terminateProcessGroup(spawnedPid, { graceMs: terminateGraceMs });
    }
  }
}

export async function probeWorkstationHealth(opts = {}) {
  const baseUrl = String(opts.baseUrl || DEFAULT_WORKSTATION_URL).replace(/\/+$/, "");
  const rawHealthPath = String(opts.healthPath || "/health");
  const healthPath = rawHealthPath.startsWith("/") ? rawHealthPath : `/${rawHealthPath}`;
  const timeoutMs = opts.timeoutMs ?? 2500;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const token = String(opts.token || "").trim();
  const includeStatus = opts.includeStatus !== false && Boolean(token);
  const healthUrl = `${baseUrl}${healthPath}`;

  let healthHttp = 0;
  let healthBody = null;
  let healthError = "";
  try {
    const res = await fetchImpl(healthUrl, {
      signal: AbortSignal.timeout(timeoutMs),
      ...(token ? { headers: { "X-Workstation-Token": token } } : {}),
    });
    healthHttp = res.status;
    const raw = await res.text();
    try { healthBody = raw ? JSON.parse(raw) : {}; } catch { healthBody = { raw: raw.slice(0, 200) }; }
    if (!res.ok || healthBody?.ok === false) {
      healthError = healthBody?.message || `HTTP ${res.status}`;
    }
  } catch (err) {
    healthError = err instanceof Error ? err.message : String(err);
  }

  let status = null;
  if (!healthError && includeStatus) {
    try {
      const sRes = await fetchImpl(`${baseUrl}/api/workstation/status`, {
        headers: { "X-Workstation-Token": token },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const sJson = await sRes.json();
      if (sRes.ok && sJson?.ok) {
        const d = sJson.data ?? {};
        status = {
          ok: true,
          http: sRes.status,
          running: Boolean(d.running),
          phase: d.phase ?? "unknown",
          cloudEnvStage: d.cloudEnvStage ?? "unknown",
          exceptionsCount: Array.isArray(d.exceptions) ? d.exceptions.length : 0,
          riskPaused: Boolean(d.riskPaused),
        };
      } else {
        status = { ok: false, http: sRes.status, message: sJson?.message || `HTTP ${sRes.status}` };
      }
    } catch (err) {
      status = { ok: false, http: 0, message: err instanceof Error ? err.message : String(err) };
    }
  }

  const ok = !healthError && (status === null || status.ok);
  return {
    ok,
    baseUrl,
    healthUrl,
    health: { ok: !healthError, http: healthHttp, body: healthBody, ...(healthError ? { error: healthError } : {}) },
    ...(status !== null ? { status } : {}),
  };
}

export async function launchDevServer(opts = {}) {
  const runId = opts.runId ?? "local";
  const port = opts.port ?? "0";
  const paths = opts.paths ?? getRunPaths(runId);
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;

  if (fs.existsSync(paths.instanceFile)) {
    const prev = JSON.parse(fs.readFileSync(paths.instanceFile, "utf8"));
    if (isPidAlive(prev.pid)) {
      throw new Error(
        `Instance ${runId} is already running (PID ${prev.pid} at ${prev.baseUrl}). Run cleanup first or pick another --run-id.`,
      );
    }
    fs.rmSync(paths.dataDir, { recursive: true, force: true });
  }

  linkWorkspacesIfNeeded(Boolean(opts.skipLinkWorkspaces));
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.artifactsDir, { recursive: true });

  const { result } = await spawnDetachedAndWait({
    label: `dev-server (${runId})`,
    scriptPath: opts.serverScript ?? SERVER_SCRIPT,
    scriptArgs: Array.isArray(opts.serverArgs)
      ? opts.serverArgs
      : ["--run-id", runId, "--port", String(port), "--host", "127.0.0.1", "--data-dir", paths.dataDir, "--reset", "--strict-auth", "--mock-ports"],
    logFile: paths.logFile,
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env,
    timeoutMs: opts.timeoutMs ?? 10_000,
    pollMs: opts.pollMs ?? 120,
    terminateGraceMs: opts.terminateGraceMs ?? 1500,
    probeFn: async () => {
      if (!fs.existsSync(paths.instanceFile)) return null;
      try {
        const meta = JSON.parse(fs.readFileSync(paths.instanceFile, "utf8"));
        const docRes = await fetchImpl(`${meta.baseUrl}/__doctor`);
        const docJson = await docRes.json();
        const ovRes = await fetchImpl(meta.apiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "admin.overview", adminToken: meta.adminToken, payload: {} }),
        });
        const ovJson = await ovRes.json();
        if (docJson.ok && ovJson.ok) {
          return { ok: true, ...meta, artifactsDir: paths.artifactsDir, seededReadyToShip: ovJson.data.readyToShipCount };
        }
      } catch {
        // still starting
      }
      return null;
    },
  });
  return result;
}

async function cmdLaunch(args) {
  const result = await launchDevServer({ runId: args["run-id"] ?? "local", port: args.port ?? "0" });
  console.log(JSON.stringify(result, null, 2));
}

async function cmdDoctor(args) {
  const runId = args["run-id"] ?? "local";
  const paths = getRunPaths(runId);
  if (!fs.existsSync(paths.instanceFile)) {
    throw new Error(`Missing instance metadata at ${paths.instanceFile}. Launch first.`);
  }
  const meta = JSON.parse(fs.readFileSync(paths.instanceFile, "utf8"));
  if (!isPidAlive(meta.pid)) {
    throw new Error(`Process PID ${meta.pid} for run ${runId} is dead.`);
  }

  const docRes = await fetch(`${meta.baseUrl}/__doctor`);
  const docJson = await docRes.json();
  if (!docJson.ok || docJson.service !== "wxtz-dev-server" || docJson.runId !== runId) {
    throw new Error(`Port ${meta.port} is NOT owned by wxtz-dev-server run ${runId}.`);
  }
  if (docJson.dataDir !== paths.dataDir) {
    throw new Error(`DataDir mismatch: expected ${paths.dataDir}, got ${docJson.dataDir}`);
  }
  const head = currentGitHead();
  if (head !== "unknown" && docJson.gitHead !== "unknown" && docJson.gitHead !== head) {
    throw new Error(`Git revision drift: server at ${docJson.gitHead}, repo HEAD at ${head}`);
  }

  const authRes = await fetch(meta.apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "admin.overview", adminToken: meta.adminToken, payload: {} }),
  });
  const authJson = await authRes.json();
  if (!authJson.ok) {
    throw new Error(`Admin JWT auth check failed: ${JSON.stringify(authJson)}`);
  }

  let workstation;
  if (args["check-workstation"] === "true" || args["ws-url"]) {
    const wsMeta = fs.existsSync(paths.wsInstanceFile)
      ? JSON.parse(fs.readFileSync(paths.wsInstanceFile, "utf8"))
      : null;
    workstation = await probeWorkstationHealth({
      baseUrl: args["ws-url"] || wsMeta?.baseUrl || DEFAULT_WORKSTATION_URL,
      token: args["ws-token"] || wsMeta?.token || process.env.WXTZ_WORKSTATION_TOKEN || "",
      healthPath: args["health-path"] || "/health",
    });
    if (!workstation.ok) {
      throw new Error(`Workstation health check failed: ${JSON.stringify(workstation)}`);
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        runId,
        pid: meta.pid,
        baseUrl: meta.baseUrl,
        apiUrl: meta.apiUrl,
        gitHead: docJson.gitHead,
        dataDir: docJson.dataDir,
        artifactsDir: paths.artifactsDir,
        counts: docJson.counts,
        ...(workstation ? { workstation } : {}),
      },
      null,
      2,
    ),
  );
}

async function cmdWorkstationStart(args, paths, runId) {
  if (fs.existsSync(paths.wsInstanceFile)) {
    const prev = JSON.parse(fs.readFileSync(paths.wsInstanceFile, "utf8"));
    if (isPidAlive(prev.pid)) {
      throw new Error(`Workstation ${runId} is already running (PID ${prev.pid} at ${prev.baseUrl}). Run workstation stop first.`);
    }
    fs.rmSync(paths.wsDir, { recursive: true, force: true });
  }
  const requestedPort = Number(args.port ?? 0);
  const port = Number.isInteger(requestedPort) && requestedPort >= 1 && requestedPort <= 65535
    ? requestedPort
    : await pickEphemeralPort();
  const token = String(args["ws-token"] || process.env.WXTZ_WORKSTATION_TOKEN || crypto.randomBytes(18).toString("hex")).trim();
  const baseUrl = `http://127.0.0.1:${port}`;
  const devMeta = fs.existsSync(paths.instanceFile) ? JSON.parse(fs.readFileSync(paths.instanceFile, "utf8")) : null;
  const healthPath = args["health-path"] || "/health";

  linkWorkspacesIfNeeded(false);
  fs.mkdirSync(paths.wsDir, { recursive: true });

  const { pid, result: probe } = await spawnDetachedAndWait({
    label: `workstation (${runId})`,
    scriptPath: WORKSTATION_SCRIPT,
    scriptArgs: [],
    logFile: paths.wsLogFile,
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      WXTZ_WORKSTATION_HOST: "127.0.0.1",
      WXTZ_WORKSTATION_PORT: String(port),
      WXTZ_WORKSTATION_TOKEN: token,
      WXTZ_STATE_PATH: paths.wsStateFile,
      WXTZ_QUEUE_PATH: paths.wsQueueFile,
      WXTZ_DISPATCH_WAL_PATH: paths.wsWalFile,
      WXTZ_DISABLE_CAFFEINATE: "1",
      WXTZ_DISABLE_DESKTOP_NOTIFY: "1",
      WXTZ_SIM_ONLY: "1",
      WXTZ_DOUDIAN_ORIGIN: String(args["doudian-origin"] || process.env.WXTZ_DOUDIAN_ORIGIN || "http://127.0.0.1:65534"),
      ...(devMeta?.apiUrl ? { WXTZ_CLOUD_API_URL: devMeta.apiUrl } : {}),
      ...(devMeta?.adminToken ? { WXTZ_ADMIN_TOKEN: devMeta.adminToken } : {}),
    },
    timeoutMs: Number(args["timeout-ms"] ?? 10_000),
    pollMs: 120,
    terminateGraceMs: 1500,
    probeFn: async () => {
      const p = await probeWorkstationHealth({ baseUrl, token, healthPath, timeoutMs: 1200 });
      return p.ok ? p : null;
    },
  });

  const meta = { runId, pid, port, baseUrl, token, stateDir: paths.wsDir, logFile: paths.wsLogFile, startedAt: Date.now() };
  fs.writeFileSync(paths.wsInstanceFile, JSON.stringify(meta, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ ok: true, ...meta, probe }, null, 2));
}

async function cmdWorkstationStatus(args, paths, runId) {
  const wsMeta = fs.existsSync(paths.wsInstanceFile) ? JSON.parse(fs.readFileSync(paths.wsInstanceFile, "utf8")) : null;
  const managed = Boolean(wsMeta && !args["ws-url"]);
  const baseUrl = args["ws-url"] || wsMeta?.baseUrl || DEFAULT_WORKSTATION_URL;
  const token = args["ws-token"] || wsMeta?.token || process.env.WXTZ_WORKSTATION_TOKEN || "";
  const pidAlive = managed ? isPidAlive(wsMeta.pid) : null;
  const probe = await probeWorkstationHealth({ baseUrl, token, healthPath: args["health-path"] || "/health" });
  const ok = probe.ok && (pidAlive === null || pidAlive);
  console.log(JSON.stringify({ ok, runId, managed, pid: managed ? wsMeta.pid : null, pidAlive, ...probe }, null, 2));
  if (!ok && args["allow-offline"] !== "true") process.exitCode = 1;
}

async function cmdWorkstationStop(paths, runId) {
  let killedPid = null;
  if (fs.existsSync(paths.wsInstanceFile)) {
    const wsMeta = JSON.parse(fs.readFileSync(paths.wsInstanceFile, "utf8"));
    const res = await terminateProcessGroup(wsMeta.pid);
    if (res.killed) killedPid = wsMeta.pid;
  }
  if (fs.existsSync(paths.wsDir)) fs.rmSync(paths.wsDir, { recursive: true, force: true });
  console.log(JSON.stringify({ ok: true, runId, killedPid, wsDirRemoved: !fs.existsSync(paths.wsDir) }, null, 2));
}

async function cmdWorkstation(args) {
  const runId = args["run-id"] ?? "local";
  const op = args._[1] ?? "status";
  const paths = getRunPaths(runId);
  if (op === "start") return cmdWorkstationStart(args, paths, runId);
  if (op === "status" || op === "health") return cmdWorkstationStatus(args, paths, runId);
  if (op === "stop") return cmdWorkstationStop(paths, runId);
  throw new Error(`Unknown workstation subcommand "${op}". Use start | status | stop.`);
}

async function cmdApi(args) {
  const runId = args["run-id"] ?? "local";
  const action = args.action;
  if (!action) throw new Error("Pass --action <cloudAction>");
  const role = args.role ?? "admin";
  const payload = args.payload ? JSON.parse(args.payload) : {};
  const paths = getRunPaths(runId);
  const meta = JSON.parse(fs.readFileSync(paths.instanceFile, "utf8"));

  const reqBody = { action, payload };
  if (role === "admin") {
    reqBody.adminToken = meta.adminToken;
  } else if (role === "mp-weaver" || role === "mp-buyer") {
    reqBody.app = role;
    reqBody.openid = args.openid ?? (role === "mp-weaver" ? "oid_w_live_01" : "oid_b_verify_01");
    if (args.unionid) reqBody.unionid = args.unionid;
  } else if (role === "internal") {
    reqBody.internalKey = meta.internalKey || INTERNAL_KEY;
  }
  if (args["now-ms"]) {
    reqBody.nowUtcMs = Number(args["now-ms"]);
  }

  const res = await fetch(meta.apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(reqBody),
  });
  const json = await res.json();
  console.log(JSON.stringify(json, null, 2));
  if (!json.ok && args["allow-error"] !== "true") {
    process.exitCode = 1;
  }
}

async function cmdInspect(args) {
  const runId = args["run-id"] ?? "local";
  const paths = getRunPaths(runId);
  if (!fs.existsSync(paths.dbFile)) {
    throw new Error(`Missing DB snapshot at ${paths.dbFile}`);
  }
  const snap = JSON.parse(fs.readFileSync(paths.dbFile, "utf8"));
  const col = args.collection;
  if (!col) {
    console.log(JSON.stringify({ updatedAt: snap.updatedAt, counts: snap.counts, portLogs: snap.portLogs }, null, 2));
    return;
  }
  const docs = snap.collections?.[col] ?? [];
  if (args.id) {
    const match = docs.find((d) => d._id === args.id) ?? null;
    console.log(JSON.stringify(match, null, 2));
    return;
  }
  console.log(JSON.stringify(docs, null, 2));
}

async function cmdCleanup(args) {
  const runId = args["run-id"] ?? "local";
  const paths = getRunPaths(runId);
  let killedPid = null;
  let killedWsPid = null;

  if (fs.existsSync(paths.instanceFile)) {
    const meta = JSON.parse(fs.readFileSync(paths.instanceFile, "utf8"));
    const res = await terminateProcessGroup(meta.pid);
    if (res.killed) killedPid = meta.pid;
  }
  if (fs.existsSync(paths.wsInstanceFile)) {
    const wsMeta = JSON.parse(fs.readFileSync(paths.wsInstanceFile, "utf8"));
    const wsRes = await terminateProcessGroup(wsMeta.pid);
    if (wsRes.killed) killedWsPid = wsMeta.pid;
  }

  if (fs.existsSync(paths.dataDir)) fs.rmSync(paths.dataDir, { recursive: true, force: true });
  if (fs.existsSync(paths.wsDir)) fs.rmSync(paths.wsDir, { recursive: true, force: true });

  const artifactsIntact = fs.existsSync(paths.artifactsDir);
  const artifactFiles = artifactsIntact ? fs.readdirSync(paths.artifactsDir) : [];

  console.log(
    JSON.stringify(
      {
        ok: true,
        runId,
        killedPid,
        killedWsPid,
        scratchRemoved: !fs.existsSync(paths.dataDir) && !fs.existsSync(paths.wsDir),
        artifactsDir: paths.artifactsDir,
        artifactsIntact,
        artifactFiles,
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseArgs(process.argv.slice(2));
  const sub = parsed._[0];

  try {
    if (sub === "launch") await cmdLaunch(parsed);
    else if (sub === "doctor") await cmdDoctor(parsed);
    else if (sub === "workstation") await cmdWorkstation(parsed);
    else if (sub === "api") await cmdApi(parsed);
    else if (sub === "inspect") await cmdInspect(parsed);
    else if (sub === "cleanup") await cmdCleanup(parsed);
    else {
      console.error("Usage: control-wxtz.mjs <launch|doctor|workstation <start|status|stop>|api|inspect|cleanup> --run-id <id> [options]");
      process.exit(1);
    }
  } catch (err) {
    console.error(`[control-wxtz:${sub ?? "unknown"}] ERROR:`, err.message);
    process.exit(1);
  }
}

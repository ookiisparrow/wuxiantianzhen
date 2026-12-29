#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildIsolatedEnv,
  fetchJson,
  readDbSnapshot,
  sleep,
  verifyPersistedDoubleEntryLedger,
  waitForCondition,
} from "../../../../scripts/sim/_lib/cloudSim.ts";
import {
  SIM_STYLES,
  makeOrderId,
  makeSimWeavers,
  makeTwinAddress,
  makeTwinAftersale,
  makeTwinBill,
  makeTwinOrder,
  makeTwinParcel,
  makeTwinProduct,
  type SimWeaverSpec,
} from "../../../../scripts/sim/_lib/twinFixtures.ts";
import {
  closeDedicatedEgoSpace,
  runEgoBrowserScript,
} from "../../../../scripts/sim/_lib/twinStack.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../..");
const TWIN_DAEMON_SCRIPT = path.join(HERE, "twin-daemon.ts");
const DEV_SERVER_SCRIPT = path.join(REPO_ROOT, "scripts/dev-server.ts");
const WORKSTATION_SCRIPT = path.join(REPO_ROOT, "packages/workstation/src/server.ts");

interface StackMeta {
  runId: string;
  gitHead: string;
  startedAt: number;
  baseDir: string;
  artifactsDir: string;
  adminPasscode: string;
  internalKey: string;
  adminToken: string;
  twin: { pid: number; port: number; origin: string; metaFile: string; logFile: string };
  cloud: { pid: number; port: number; baseUrl: string; apiUrl: string; dataDir: string; dbFile: string; logFile: string };
  workstation: {
    pid: number;
    port: number;
    baseUrl: string;
    token: string;
    statePath: string;
    queuePath: string;
    walPath: string;
    overridePath: string;
    hotFolderDir: string;
    logFile: string;
  };
  egoSpaces: { twin: string; admin: string };
  weavers: { main: SimWeaverSpec; cancel: SimWeaverSpec };
}

interface ParsedArgs {
  _: string[];
  [key: string]: string | string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i] ?? "";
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

function argStr(args: ParsedArgs, key: string, fallback = ""): string {
  const v = args[key];
  return typeof v === "string" ? v : fallback;
}

function getPaths(runId: string) {
  if (!runId || !/^[a-zA-Z0-9_-]+$/.test(runId)) {
    throw new Error("Pass a valid --run-id <alphanumeric-id>");
  }
  const baseDir = path.join("/tmp", `wxtz-bizflow-${runId}`);
  const artifactsDir = path.join(REPO_ROOT, ".verify-artifacts", `bizflow-${runId}`);
  return {
    baseDir,
    stackFile: path.join(baseDir, "stack.json"),
    twinMetaFile: path.join(baseDir, "twin.json"),
    twinLogFile: path.join(baseDir, "twin.log"),
    cloudDataDir: path.join(baseDir, "cloud-data"),
    cloudInstanceFile: path.join(baseDir, "cloud-data", "instance.json"),
    cloudDbFile: path.join(baseDir, "cloud-data", "db.json"),
    cloudLogFile: path.join(baseDir, "cloud.log"),
    wsDir: path.join(baseDir, "workstation"),
    wsStatePath: path.join(baseDir, "workstation", "workstation-state.json"),
    wsQueuePath: path.join(baseDir, "workstation", "workstation-queue.json"),
    wsWalPath: path.join(baseDir, "workstation", "dispatch-wal.json"),
    wsOverridePath: path.join(baseDir, "workstation", "locators.override.json"),
    hotFolderDir: path.join(baseDir, "hot-folder"),
    wsLogFile: path.join(baseDir, "workstation.log"),
    artifactsDir,
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

function killPidOrGroup(pid: number, signal: NodeJS.Signals = "SIGTERM"): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ESRCH" || code === "EPERM" || code === "EINVAL") {
      try {
        process.kill(pid, signal);
        return true;
      } catch (inner) {
        if ((inner as NodeJS.ErrnoException | null)?.code === "ESRCH") return false;
        throw inner;
      }
    }
    throw err;
  }
}

async function terminatePid(pid: number, graceMs = 3000): Promise<{ killed: boolean; forced: boolean }> {
  if (!isPidAlive(pid)) return { killed: false, forced: false };
  if (!killPidOrGroup(pid, "SIGTERM")) return { killed: false, forced: false };
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && isPidAlive(pid)) await sleep(80);
  let forced = false;
  if (isPidAlive(pid)) {
    forced = true;
    killPidOrGroup(pid, "SIGKILL");
    const hard = Date.now() + 1000;
    while (Date.now() < hard && isPidAlive(pid)) await sleep(40);
  }
  return { killed: true, forced };
}

function pickEphemeralPort(): Promise<number> {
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

function currentGitHead(): string {
  try {
    return execSync("git rev-parse --short HEAD", { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function linkWorkspaces(): void {
  execSync(`"${process.execPath}" "${path.join(REPO_ROOT, "scripts/link-workspaces.mjs")}"`, {
    cwd: REPO_ROOT,
    stdio: "ignore",
  });
}

function writeStackMeta(stackFile: string, meta: StackMeta): void {
  const tmp = `${stackFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, stackFile);
}

function readStackMeta(runId: string): StackMeta {
  const paths = getPaths(runId);
  if (!fs.existsSync(paths.stackFile)) {
    throw new Error(`Missing stack metadata at ${paths.stackFile}. Run launch first.`);
  }
  return JSON.parse(fs.readFileSync(paths.stackFile, "utf8")) as StackMeta;
}

async function spawnDetachedAndWait<T>(opts: {
  label: string;
  scriptPath: string;
  scriptArgs: string[];
  logFile: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  pollMs?: number;
  probeFn: () => Promise<T | null>;
}): Promise<{ pid: number; result: T }> {
  const outFd = fs.openSync(opts.logFile, "a");
  let child;
  try {
    child = spawn(process.execPath, [opts.scriptPath, ...opts.scriptArgs], {
      cwd: REPO_ROOT,
      detached: true,
      stdio: ["ignore", outFd, outFd],
      env: opts.env,
    });
  } finally {
    fs.closeSync(outFd);
  }
  const pid = child.pid ?? 0;
  let spawnErr: Error | null = null;
  let earlyExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  child.once("error", (err) => { spawnErr = err; });
  child.once("exit", (code, signal) => { earlyExit = { code, signal }; });
  child.unref();

  let ready = false;
  try {
    const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
    while (Date.now() < deadline) {
      if (spawnErr) throw spawnErr;
      if (earlyExit) {
        const logs = fs.existsSync(opts.logFile) ? fs.readFileSync(opts.logFile, "utf8").slice(-2000) : "";
        throw new Error(`${opts.label} exited early (code=${earlyExit.code}, signal=${earlyExit.signal}).\n${logs}`);
      }
      const res = await opts.probeFn();
      if (res) {
        ready = true;
        return { pid, result: res };
      }
      await sleep(opts.pollMs ?? 150);
    }
    const logs = fs.existsSync(opts.logFile) ? fs.readFileSync(opts.logFile, "utf8").slice(-2000) : "";
    throw new Error(`Timed out waiting for ${opts.label}.\n${logs}`);
  } finally {
    if (!ready && pid > 0) await terminatePid(pid, 1500);
  }
}

async function invokeCloud<T = Record<string, unknown>>(
  meta: StackMeta,
  action: string,
  payload: Record<string, unknown> = {},
  opts: { role?: "admin" | "mp-weaver" | "mp-buyer" | "internal" | "public"; openid?: string; nowUtcMs?: number; allowError?: boolean } = {},
): Promise<{ ok: boolean; status: number; code?: string; message?: string; data?: T }> {
  const role = opts.role ?? "admin";
  const body: Record<string, unknown> = { action, payload };
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (role === "admin") {
    body.adminToken = meta.adminToken;
    headers.Authorization = `Bearer ${meta.adminToken}`;
  } else if (role === "mp-weaver" || role === "mp-buyer") {
    body.app = role;
    if (opts.openid) body.openid = opts.openid;
  } else if (role === "internal") {
    body.internalKey = meta.internalKey;
  }
  if (opts.nowUtcMs !== undefined) body.nowUtcMs = opts.nowUtcMs;
  const r = await fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>(
    meta.cloud.apiUrl,
    { method: "POST", headers, body: JSON.stringify(body) },
    60_000,
  );
  const ok = r.ok && r.json.ok === true;
  if (!ok && !opts.allowError) {
    throw new Error(`cloud ${action} (${role}) failed [HTTP ${r.status} ${r.json.code ?? ""}]: ${r.json.message ?? r.rawText}`);
  }
  return { ok, status: r.status, code: r.json.code, message: r.json.message, data: r.json.data };
}

async function callWs<T = Record<string, unknown>>(
  meta: StackMeta,
  method: "GET" | "POST",
  routePath: string,
  body?: Record<string, unknown>,
  timeoutMs = 120_000,
): Promise<{ ok: boolean; status: number; data?: T; message?: string; rawText: string }> {
  const headers: Record<string, string> = { "X-Workstation-Token": meta.workstation.token };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetchJson<{ ok: boolean; data?: T; message?: string }>(
    `${meta.workstation.baseUrl}${routePath}`,
    { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) },
    timeoutMs,
  );
  return { ok: r.ok && r.json.ok === true, status: r.status, data: r.json.data, message: r.json.message, rawText: r.rawText };
}

async function advanceClock(meta: StackMeta, advanceMs: number): Promise<{ nowUtcMs: number; ran: Record<string, unknown> }> {
  const r = await fetchJson<{ ok: boolean; nowUtcMs?: number; adminToken?: string; ran?: Record<string, unknown>; message?: string }>(
    `${meta.cloud.baseUrl}/__dev/time`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ advanceMs }) },
    60_000,
  );
  if (!r.ok || !r.json.ok) {
    throw new Error(`Clock advance failed: ${r.json.message ?? r.rawText}`);
  }
  if (r.json.adminToken) {
    meta.adminToken = r.json.adminToken;
    writeStackMeta(getPaths(meta.runId).stackFile, meta);
    await callWs(meta, "POST", "/api/workstation/config", { cloudAdminToken: meta.adminToken });
  }
  return { nowUtcMs: Number(r.json.nowUtcMs ?? Date.now()), ran: r.json.ran ?? {} };
}

async function alignClockToDaytimeCst(meta: StackMeta): Promise<number> {
  const curRes = await fetchJson<{ nowUtcMs?: number }>(`${meta.cloud.baseUrl}/__dev/time`);
  const curMs = Number(curRes.json.nowUtcMs ?? Date.now());
  const cstNow = new Date(curMs + 8 * 3600_000);
  const cstHour = cstNow.getUTCHours();
  if (cstHour >= 9 && cstHour < 16) return 0;
  const today1030UtcMs = Date.UTC(cstNow.getUTCFullYear(), cstNow.getUTCMonth(), cstNow.getUTCDate(), 2, 30, 0, 0);
  const targetMs = today1030UtcMs > curMs ? today1030UtcMs : today1030UtcMs + 86_400_000;
  const advanceMs = Math.max(60_000, targetMs - curMs);
  await advanceClock(meta, advanceMs);
  return advanceMs;
}

async function cmdLaunch(args: ParsedArgs): Promise<void> {
  const runId = argStr(args, "run-id", "local");
  const paths = getPaths(runId);

  if (fs.existsSync(paths.stackFile)) {
    const prev = JSON.parse(fs.readFileSync(paths.stackFile, "utf8")) as StackMeta;
    const alive = [prev.twin?.pid, prev.cloud?.pid, prev.workstation?.pid].filter((p) => isPidAlive(p));
    if (alive.length > 0) {
      throw new Error(`Stack ${runId} already has running PIDs (${alive.join(", ")}). Run cleanup first or pick a new --run-id.`);
    }
    fs.rmSync(paths.baseDir, { recursive: true, force: true });
  }

  linkWorkspaces();
  fs.mkdirSync(paths.cloudDataDir, { recursive: true });
  fs.mkdirSync(paths.wsDir, { recursive: true });
  fs.mkdirSync(paths.hotFolderDir, { recursive: true });
  fs.mkdirSync(paths.artifactsDir, { recursive: true });

  const wsPort = await pickEphemeralPort();
  const wsToken = `bizflow_${runId}_${crypto.randomBytes(12).toString("hex")}`;
  const adminPasscode = `wxtz-bizflow-${runId}-passcode-2026`;
  const jwtSecret = `wxtz-bizflow-${runId}-jwt-2026-min32chars`;
  const bankKey = `wxtz-bizflow-${runId}-bank-2026-min32chars`;
  const internalKey = `wxtz-bizflow-${runId}-internal-2026`;
  const egoTwinSpace = `wxtz-bizflow-twin-${runId}`;
  const egoAdminSpace = `wxtz-bizflow-admin-${runId}`;

  const startedPids: number[] = [];
  try {
    // 1. Local Doudian Digital Twin
    const twinSpawn = await spawnDetachedAndWait<{ pid: number; port: number; origin: string }>({
      label: `twin (${runId})`,
      scriptPath: TWIN_DAEMON_SCRIPT,
      scriptArgs: ["--host", "127.0.0.1", "--port", "0", "--meta-file", paths.twinMetaFile],
      logFile: paths.twinLogFile,
      env: buildIsolatedEnv(process.env, {}, `bizflow-twin-${runId}`),
      probeFn: async () => {
        if (!fs.existsSync(paths.twinMetaFile)) return null;
        const m = JSON.parse(fs.readFileSync(paths.twinMetaFile, "utf8")) as { pid: number; port: number; origin: string };
        const st = await fetchJson(`${m.origin}/__chaos/state`, {}, 2000).catch(() => null);
        return st?.ok ? m : null;
      },
    });
    startedPids.push(twinSpawn.pid);
    const twinMeta = twinSpawn.result;

    // 2. Isolated Cloud Dev-Server + Admin Web Console
    const cloudSpawn = await spawnDetachedAndWait<{ pid: number; port: number; baseUrl: string; apiUrl: string; adminToken: string }>({
      label: `cloud-dev-server (${runId})`,
      scriptPath: DEV_SERVER_SCRIPT,
      scriptArgs: [
        "--run-id", `bizflow-${runId}`,
        "--port", "0",
        "--host", "127.0.0.1",
        "--data-dir", paths.cloudDataDir,
        "--reset",
        "--strict-auth",
        "--mock-ports",
      ],
      logFile: paths.cloudLogFile,
      env: buildIsolatedEnv(process.env, {
        WXTZ_ADMIN_PASSCODE: adminPasscode,
        WXTZ_ADMIN_JWT_SECRET: jwtSecret,
        WXTZ_BANK_CRYPTO_KEY: bankKey,
        WXTZ_INTERNAL_KEY: internalKey,
        WXTZ_OVERRIDE_PATH: paths.wsOverridePath,
        WXTZ_WORKSTATION_TOKEN: wsToken,
      }, `bizflow-cloud-${runId}`),
      probeFn: async () => {
        if (!fs.existsSync(paths.cloudInstanceFile)) return null;
        const m = JSON.parse(fs.readFileSync(paths.cloudInstanceFile, "utf8")) as { pid: number; port: number; baseUrl: string; apiUrl: string; adminToken: string };
        const doc = await fetchJson<{ ok: boolean }>(`${m.baseUrl}/__doctor`, {}, 2000).catch(() => null);
        return doc?.ok && doc.json.ok ? m : null;
      },
    });
    startedPids.push(cloudSpawn.pid);
    const cloudMeta = cloudSpawn.result;

    // 3. Real Workstation bound exclusively to local Digital Twin + isolated Cloud
    const wsOrigin = `http://127.0.0.1:${wsPort}`;
    const wsSpawn = await spawnDetachedAndWait<{ ok: boolean }>({
      label: `workstation (${runId})`,
      scriptPath: WORKSTATION_SCRIPT,
      scriptArgs: [],
      logFile: paths.wsLogFile,
      env: buildIsolatedEnv(process.env, {
        WXTZ_WORKSTATION_HOST: "127.0.0.1",
        WXTZ_WORKSTATION_PORT: String(wsPort),
        WXTZ_WORKSTATION_TOKEN: wsToken,
        WXTZ_STATE_PATH: paths.wsStatePath,
        WXTZ_QUEUE_PATH: paths.wsQueuePath,
        WXTZ_DISPATCH_WAL_PATH: paths.wsWalPath,
        WXTZ_OVERRIDE_PATH: paths.wsOverridePath,
        WXTZ_HOT_FOLDER_DIR: paths.hotFolderDir,
        WXTZ_EGO_SPACE_NAME: egoTwinSpace,
        WXTZ_DOUDIAN_ORIGIN: twinMeta.origin,
        WXTZ_CLOUD_API_URL: cloudMeta.apiUrl,
        WXTZ_ADMIN_TOKEN: cloudMeta.adminToken,
        WXTZ_DISABLE_CAFFEINATE: "1",
        WXTZ_DISABLE_DESKTOP_NOTIFY: "1",
      }, `bizflow-ws-${runId}`),
      probeFn: async () => {
        const h = await fetchJson<{ ok: boolean }>(`${wsOrigin}/health`, {}, 2000).catch(() => null);
        return h?.ok && h.json.ok ? { ok: true } : null;
      },
    });
    startedPids.push(wsSpawn.pid);

    const weavers = makeSimWeavers({ idPrefix: `bf_${runId.slice(0, 6)}`, noBase: 26300, phonePrefix: "1381300", addrPrefix: "addr_bf", streetBase: 300 });
    const [wMain, wCancel] = weavers;
    assert(wMain && wCancel, "Expected two bizflow weaver fixtures");

    const meta: StackMeta = {
      runId,
      gitHead: currentGitHead(),
      startedAt: Date.now(),
      baseDir: paths.baseDir,
      artifactsDir: paths.artifactsDir,
      adminPasscode,
      internalKey,
      adminToken: cloudMeta.adminToken,
      twin: { pid: twinMeta.pid, port: twinMeta.port, origin: twinMeta.origin, metaFile: paths.twinMetaFile, logFile: paths.twinLogFile },
      cloud: { pid: cloudMeta.pid, port: cloudMeta.port, baseUrl: cloudMeta.baseUrl, apiUrl: cloudMeta.apiUrl, dataDir: paths.cloudDataDir, dbFile: paths.cloudDbFile, logFile: paths.cloudLogFile },
      workstation: {
        pid: wsSpawn.pid,
        port: wsPort,
        baseUrl: wsOrigin,
        token: wsToken,
        statePath: paths.wsStatePath,
        queuePath: paths.wsQueuePath,
        walPath: paths.wsWalPath,
        overridePath: paths.wsOverridePath,
        hotFolderDir: paths.hotFolderDir,
        logFile: paths.wsLogFile,
      },
      egoSpaces: { twin: egoTwinSpace, admin: egoAdminSpace },
      weavers: { main: wMain, cancel: wCancel },
    };
    writeStackMeta(paths.stackFile, meta);

    // Configure workstation against twin + cloud
    const cfgRes = await callWs(meta, "POST", "/api/workstation/config", {
      channelDriver: "ego_cdp",
      autopilotEnabled: false,
      autopilotMode: "full_auto",
      enableAutoStockCruise: false,
      enableFrontierPush: true,
      onlinePostDirectRpc: true,
      doudianShopId: "D1",
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      cloudEndpointUrl: meta.cloud.apiUrl,
      cloudAdminToken: meta.adminToken,
      csvHotFolderDir: paths.hotFolderDir,
    });
    assert(cfgRes.ok, `Workstation config failed: ${cfgRes.rawText}`);

    // Align cloud clock to daytime CST for dispatch wave, configure immediate dispatch window, clean seed ready order
    const clockShiftedMs = await alignClockToDaytimeCst(meta);
    await invokeCloud(meta, "admin.updateSettings", {
      dispatch: { dispatchStart: "00:00", dispatchEnd: "23:59" },
      doudian: { driver: "ego_cdp", presaleCoolMin: 0, spotCoolMin: 0 },
    });
    await invokeCloud(meta, "admin.commitDouyinCsv", {
      orderRows: [],
      refundRows: [{ externalOrderId: "DY_SEED_READY_01", refundStatus: "refunded", stage: "confirmed", reason: "bizflow baseline cleanup" }],
      confirmZeroRefundsToday: false,
      doudianShopId: "D1",
    });

    // Seed styles + Doudian product bindings + two fresh weavers (creditScore=100 -> mandatory blind QC)
    await invokeCloud(meta, "admin.upsertPattern", {
      _id: "pat_momo_01", skuCode: "TZ-MOMO-01", version: 1, status: "approved",
      parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "奶白 环起 6X", stitchCount: 6 }] }],
    });
    await invokeCloud(meta, "admin.upsertStyle", {
      _id: "TZ-MOMO-01", name: "无限天真·momo 钥匙扣", standardMin: 75, patternId: "pat_momo_01",
      yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 15 }], yarnPoolAccrualFen: 350, craftFeeFen: 2400, weaverShipShareFen: 300, status: "active",
    });
    await invokeCloud(meta, "admin.upsertProduct", {
      _id: "prod_momo_mto", skuCode: "TZ-MOMO-01", saleType: "made_to_order", title: "无限天真·momo 钥匙扣", priceFen: 4900, isOnSale: true,
    });
    for (const st of SIM_STYLES) {
      await invokeCloud(meta, "admin.bindStyleDoudianProduct", { skuCode: st.skuCode, doudianProductId: st.productId, autoSyncDoudianStock: true });
    }
    for (const seedUid of ["usr_w_live_01", "usr_e2e_weaver_zj01", "usr_w_mp_02"]) {
      await invokeCloud(meta, "admin.manageWeaverStatus", { userId: seedUid, acceptingOrders: false }, { allowError: true });
    }
    for (const w of [wMain, wCancel]) {
      await invokeCloud(meta, "admin.upsertWeaverProfile", {
        userId: w.userId, phone: w.phone, realName: w.realName, nickname: w.realName, weaverNo: w.weaverNo,
        regionCode: "jzh", pool: "live", shippingMode: "auto_pickup", doudianShopId: "D1", doudianAddrSyncState: "synced",
        acceptingOrders: w.userId === wMain.userId, dailyCapacityMin: 480, creditScore: 100,
        sendAddress: { province: w.province, city: w.city, district: w.district, detail: w.detail, contactName: w.realName, contactPhone: w.phone },
      });
      await invokeCloud(meta, "auth.login", { phoneCode: `wx_phone_${w.phone}`, nickname: w.realName }, { role: "mp-weaver", openid: w.openid });
      const stickers = await invokeCloud<{ codes: string[] }>(meta, "admin.generateBagStickers", { weaverId: w.userId, qty: 6 });
      w.bagCodes.push(...(stickers.data?.codes ?? []));
    }
    writeStackMeta(paths.stackFile, meta);

    // Seed baseline products + weaver send addresses on Digital Twin
    const baseProducts = SIM_STYLES.map((st) => makeTwinProduct({ productId: st.productId, skuId: st.skuId, skuCode: st.skuCode, title: st.name, priceFen: st.priceFen, stockNum: 30 }));
    await fetchJson(`${meta.twin.origin}/__chaos/reset`, { method: "POST" });
    await fetchJson(`${meta.twin.origin}/__chaos/seed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        products: baseProducts,
        addresses: [makeTwinAddress(wMain, true), makeTwinAddress(wCancel, false)],
        orders: [],
        aftersales: [],
        parcels: [],
        shippingBills: [],
      }),
    });

    console.log(JSON.stringify({
      ok: true,
      runId,
      gitHead: meta.gitHead,
      clockShiftedMs,
      adminUrl: `${meta.cloud.baseUrl}/?wsPort=${meta.workstation.port}`,
      twinUrl: `${meta.twin.origin}/ffa/morder/order/list`,
      cloud: { pid: meta.cloud.pid, baseUrl: meta.cloud.baseUrl, dataDir: meta.cloud.dataDir },
      workstation: { pid: meta.workstation.pid, baseUrl: meta.workstation.baseUrl },
      twin: { pid: meta.twin.pid, origin: meta.twin.origin },
      weavers: {
        main: { userId: wMain.userId, weaverNo: wMain.weaverNo, openid: wMain.openid, bagCodes: wMain.bagCodes },
        cancel: { userId: wCancel.userId, weaverNo: wCancel.weaverNo, openid: wCancel.openid, bagCodes: wCancel.bagCodes },
      },
      artifactsDir: meta.artifactsDir,
    }, null, 2));
  } catch (err) {
    for (const pid of startedPids.reverse()) await terminatePid(pid, 1500);
    throw err;
  }
}

async function cmdDoctor(args: ParsedArgs): Promise<void> {
  const runId = argStr(args, "run-id", "local");
  const paths = getPaths(runId);
  const meta = readStackMeta(runId);

  const pidChecks = {
    twin: isPidAlive(meta.twin.pid),
    cloud: isPidAlive(meta.cloud.pid),
    workstation: isPidAlive(meta.workstation.pid),
  };
  if (!pidChecks.twin || !pidChecks.cloud || !pidChecks.workstation) {
    throw new Error(`One or more stack processes are dead: ${JSON.stringify(pidChecks)}`);
  }

  const head = currentGitHead();
  const [twinRes, cloudDoc, wsHealth, wsStatus, ovRes] = await Promise.all([
    fetchJson<{ csrfToken?: string; submittedOnlinePosts?: unknown[] }>(`${meta.twin.origin}/__chaos/state`, {}, 3000),
    fetchJson<{ ok: boolean; service: string; runId: string; gitHead: string; dataDir: string; counts: Record<string, number> }>(`${meta.cloud.baseUrl}/__doctor`, {}, 3000),
    fetchJson<{ ok: boolean }>(`${meta.workstation.baseUrl}/health`, {}, 3000),
    callWs<{ running: boolean; phase: string; cloudEnvStage: string; riskPaused?: unknown; exceptions?: unknown[] }>(meta, "GET", "/api/workstation/status", undefined, 3000),
    invokeCloud<{ readyToShipCount: number }>(meta, "admin.overview"),
  ]);

  assert(twinRes.ok && twinRes.json.csrfToken, "Digital Twin /__chaos/state check failed");
  assert(cloudDoc.ok && cloudDoc.json.ok && cloudDoc.json.service === "wxtz-dev-server", "Cloud /__doctor check failed");
  assert.equal(cloudDoc.json.dataDir, paths.cloudDataDir, "Cloud dataDir mismatch");
  if (head !== "unknown" && cloudDoc.json.gitHead !== "unknown") {
    assert.equal(cloudDoc.json.gitHead, head, `Git revision drift: server=${cloudDoc.json.gitHead}, repo=${head}`);
  }
  assert(wsHealth.ok && wsHealth.json.ok, "Workstation /health failed");
  assert(wsStatus.ok && wsStatus.data, `Workstation /api/workstation/status failed: ${wsStatus.rawText}`);
  assert(ovRes.ok, "Cloud admin.overview JWT auth failed");

  const report = {
    ok: true,
    runId,
    gitHead: cloudDoc.json.gitHead,
    pids: { twin: meta.twin.pid, cloud: meta.cloud.pid, workstation: meta.workstation.pid },
    urls: {
      adminUrl: `${meta.cloud.baseUrl}/?wsPort=${meta.workstation.port}`,
      cloudApiUrl: meta.cloud.apiUrl,
      workstationUrl: meta.workstation.baseUrl,
      twinOrigin: meta.twin.origin,
    },
    isolation: {
      simOnly: true,
      loopbackTwin: meta.twin.origin.startsWith("http://127.0.0.1:"),
      dataDir: cloudDoc.json.dataDir,
    },
    workstationStatus: {
      running: wsStatus.data.running,
      phase: wsStatus.data.phase,
      cloudEnvStage: wsStatus.data.cloudEnvStage,
      riskPaused: Boolean(wsStatus.data.riskPaused),
      exceptionsCount: Array.isArray(wsStatus.data.exceptions) ? wsStatus.data.exceptions.length : 0,
    },
    counts: cloudDoc.json.counts,
    artifactsDir: meta.artifactsDir,
  };
  console.log(JSON.stringify(report, null, 2));
}

async function cmdApi(args: ParsedArgs): Promise<void> {
  const runId = argStr(args, "run-id", "local");
  const action = argStr(args, "action");
  if (!action) throw new Error("Pass --action <cloudAction>");
  const role = argStr(args, "role", "admin") as "admin" | "mp-weaver" | "mp-buyer" | "internal" | "public";
  const payload = argStr(args, "payload") ? (JSON.parse(argStr(args, "payload")) as Record<string, unknown>) : {};
  const meta = readStackMeta(runId);
  const nowStr = argStr(args, "now-ms");
  const res = await invokeCloud(meta, action, payload, {
    role,
    ...(argStr(args, "openid") ? { openid: argStr(args, "openid") } : {}),
    ...(nowStr ? { nowUtcMs: Number(nowStr) } : {}),
    allowError: argStr(args, "allow-error") === "true",
  });
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok && argStr(args, "allow-error") !== "true") process.exitCode = 1;
}

async function cmdWs(args: ParsedArgs): Promise<void> {
  const runId = argStr(args, "run-id", "local");
  const method = argStr(args, "method", "GET").toUpperCase() as "GET" | "POST";
  const routePath = argStr(args, "path", "/api/workstation/status");
  const body = argStr(args, "body") ? (JSON.parse(argStr(args, "body")) as Record<string, unknown>) : undefined;
  const meta = readStackMeta(runId);
  const res = await callWs(meta, method, routePath, body);
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok && argStr(args, "allow-error") !== "true") process.exitCode = 1;
}

async function cmdTwin(args: ParsedArgs): Promise<void> {
  const runId = argStr(args, "run-id", "local");
  const op = argStr(args, "op", "state");
  const meta = readStackMeta(runId);
  const body = argStr(args, "body") ? (JSON.parse(argStr(args, "body")) as Record<string, unknown>) : undefined;
  const routeMap: Record<string, { method: "GET" | "POST"; path: string }> = {
    state: { method: "GET", path: "/__chaos/state" },
    reset: { method: "POST", path: "/__chaos/reset" },
    seed: { method: "POST", path: "/__chaos/seed" },
    config: { method: "POST", path: "/__chaos/config" },
  };
  const spec = routeMap[op];
  if (!spec) throw new Error(`Unknown twin --op "${op}". Use state | reset | seed | config.`);
  const r = await fetchJson(
    `${meta.twin.origin}${spec.path}`,
    {
      method: spec.method,
      ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    },
    15_000,
  );
  console.log(JSON.stringify(r.json, null, 2));
  if (!r.ok) process.exitCode = 1;
}

async function cmdClock(args: ParsedArgs): Promise<void> {
  const runId = argStr(args, "run-id", "local");
  const meta = readStackMeta(runId);
  const days = argStr(args, "days") ? Number(argStr(args, "days")) : 0;
  const ms = argStr(args, "advance-ms") ? Number(argStr(args, "advance-ms")) : days * 86_400_000;
  if (!Number.isFinite(ms) || ms <= 0) {
    const r = await fetchJson(`${meta.cloud.baseUrl}/__dev/time`);
    console.log(JSON.stringify(r.json, null, 2));
    return;
  }
  const out = await advanceClock(meta, ms);
  console.log(JSON.stringify({ ok: true, advancedMs: ms, ...out }, null, 2));
}

async function cmdInspect(args: ParsedArgs): Promise<void> {
  const runId = argStr(args, "run-id", "local");
  const meta = readStackMeta(runId);
  if (argStr(args, "ledger-audit") === "true") {
    const audit = verifyPersistedDoubleEntryLedger(meta.cloud.dbFile);
    console.log(JSON.stringify({ ok: audit.unbalancedEntryIds.length === 0 && audit.accountDrifts.length === 0 && audit.negativeWalletCount === 0 && audit.totalDebitFen === audit.totalCreditFen, ...audit }, null, 2));
    return;
  }
  const snap = readDbSnapshot(meta.cloud.dbFile);
  const col = argStr(args, "collection");
  if (!col) {
    const counts: Record<string, number> = {};
    for (const [k, v] of Object.entries(snap.collections)) counts[k] = v.length;
    console.log(JSON.stringify({ updatedAt: snap.updatedAt, counts }, null, 2));
    return;
  }
  const docs = snap.collections[col] ?? [];
  const docId = argStr(args, "id");
  if (docId) {
    console.log(JSON.stringify(docs.find((d) => d._id === docId) ?? null, null, 2));
    return;
  }
  console.log(JSON.stringify(docs, null, 2));
}

async function cmdRunMainline(args: ParsedArgs): Promise<void> {
  const runId = argStr(args, "run-id", "local");
  const meta = readStackMeta(runId);
  const outDir = meta.artifactsDir;
  fs.mkdirSync(outDir, { recursive: true });
  const t0 = Date.now();
  const egoEnv = buildIsolatedEnv(process.env, { WXTZ_WORKSTATION_TOKEN: meta.workstation.token }, `bizflow-ui-${runId}`);
  const adminUrl = `${meta.cloud.baseUrl}/?wsPort=${meta.workstation.port}`;
  const wMain = meta.weavers.main;
  const wCancel = meta.weavers.cancel;
  const screenshots: string[] = [];
  const stageLog: Array<{ stage: string; ok: boolean; detail: Record<string, unknown> }> = [];

  const runAdminUi = async <T = Record<string, unknown>>(body: string, timeoutMs = 90_000): Promise<T> => {
    const helper = `
      const openManualMenu = async (page) => {
        for (let attempt = 0; attempt < 3; attempt++) {
          await page.waitForFunction(() => !document.querySelector("#btnWsStopNow"), undefined, { timeout: 10000 }).catch(() => {});
          await page.click("#btnManualMenu");
          const opened = await page.waitForFunction(() => {
            const p = document.querySelector("#manualMenuPopover");
            return Boolean(p && !p.hidden);
          }, undefined, { timeout: 1200 }).then(() => true).catch(() => false);
          if (opened) return;
        }
        throw new Error("Failed to open #manualMenuPopover after 3 clicks");
      };
    `;
    const res = await runEgoBrowserScript<T>(`const fs = await import("node:fs");\n${helper}\n${body}`, { childEnv: egoEnv, timeoutMs });
    if (!res.ok || !res.data) throw new Error(`Admin ego-browser step failed: ${res.err ?? "empty result"}`);
    return res.data;
  };

  const orderMainId = makeOrderId(8, 101);
  const orderCancelId = makeOrderId(8, 102);

  // Save Stage 0 doctor snapshot
  const preDoc = await fetchJson(`${meta.cloud.baseUrl}/__doctor`);
  fs.writeFileSync(path.join(outDir, "00-doctor.json"), JSON.stringify({ runId, gitHead: meta.gitHead, doctor: preDoc.json }, null, 2));

  // === STAGE 1: 抖店仿真进单 -> 派单 ===
  const twinOrderMain = makeTwinOrder({
    orderId: orderMainId, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件", paidFen: 5800, createdAgoSec: 900,
  });
  await fetchJson(`${meta.twin.origin}/__chaos/seed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "merge", orders: [twinOrderMain] }),
  });

  const stage1Ui = await runAdminUi<{ doudianTitle: string; syncToast: string }>(`
    const task = await createTaskSpace(${JSON.stringify(meta.egoSpaces.admin)});
    const page = task.page("p1");
    await page.goto(${JSON.stringify(`${meta.twin.origin}/ffa/morder/order/list`)});
    await page.waitForFunction(() => (document.body?.textContent || "").includes("仿真孪生"), undefined, { timeout: 15000 });
    await page.waitForTimeout(400);
    const doudianTitle = await page.title();
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "01-doudian-twin-order.png"))} });

    await page.goto(${JSON.stringify(adminUrl)});
    await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); localStorage.setItem("wxtz_admin_db_mode_v1", "local"); });
    await page.goto(${JSON.stringify(adminUrl)});
    await page.waitForFunction(() => {
      const b = document.querySelector("#btnOpenAuth");
      return Boolean(b && b.textContent && b.textContent.includes("账号") && !document.body.classList.contains("helper-offline"));
    }, undefined, { timeout: 25000 });
    await page.waitForTimeout(400);
    await page.waitForFunction(() => !document.querySelector("#btnWsStopNow"), undefined, { timeout: 10000 }).catch(() => {});
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "02-admin-workstation-online.png"))} });

    await openManualMenu(page);
    await page.click('#manualMenuPopover button[data-wave="sync_all"]');
    await page.waitForFunction(() => (document.querySelector("#toastText")?.textContent || "").includes("同步完成"), undefined, { timeout: 45000 });
    const syncToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    fs.writeFileSync(OUT_FILE, JSON.stringify({ doudianTitle, syncToast }), "utf8");
  `);
  screenshots.push("01-doudian-twin-order.png", "02-admin-workstation-online.png");

  const mainCardPulled = await waitForCondition(async () => {
    const r = await invokeCloud<{ found: boolean; packageId?: string; packageStatus?: string }>(meta, "admin.lookupOrderFulfillmentCard", { externalOrderId: orderMainId });
    return r.data?.found && r.data.packageId ? r.data : null;
  }, { timeoutMs: 15_000, pollMs: 300, label: "main order pulled into cloud" });
  const pkgMainId = mainCardPulled.packageId!;

  await invokeCloud(meta, "cron.dispatchTick", {}, { role: "internal" });
  const mainCardOffered = (await invokeCloud<{ packageStatus?: string; weaverNo?: string }>(meta, "admin.lookupOrderFulfillmentCard", { externalOrderId: orderMainId })).data!;
  assert.equal(mainCardOffered.packageStatus, "offered");
  assert.equal(mainCardOffered.weaverNo, wMain.weaverNo);

  // Also ingest & dispatch second order (orderCancelId) to wCancel for Stage 3 退单撤件 branch
  await invokeCloud(meta, "admin.manageWeaverStatus", { userId: wMain.userId, acceptingOrders: false });
  await invokeCloud(meta, "admin.manageWeaverStatus", { userId: wCancel.userId, acceptingOrders: true });
  const twinOrderCancel = makeTwinOrder({
    orderId: orderCancelId, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件", paidFen: 5800, createdAgoSec: 840,
  });
  await fetchJson(`${meta.twin.origin}/__chaos/seed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "merge", orders: [twinOrderCancel] }),
  });
  const syncCancelRes = await callWs(meta, "POST", "/api/workstation/sync-orders", { pullOnly: true });
  assert(syncCancelRes.ok, `Sync cancel-branch order failed: ${syncCancelRes.rawText}`);
  const cancelCardPulled = await waitForCondition(async () => {
    const r = await invokeCloud<{ found: boolean; packageId?: string }>(meta, "admin.lookupOrderFulfillmentCard", { externalOrderId: orderCancelId });
    return r.data?.found && r.data.packageId ? r.data : null;
  }, { timeoutMs: 15_000, pollMs: 300, label: "cancel-branch order pulled into cloud" });
  const pkgCancelId = cancelCardPulled.packageId!;
  await invokeCloud(meta, "cron.dispatchTick", {}, { role: "internal" });
  const cancelCardOffered = (await invokeCloud<{ packageStatus?: string; weaverNo?: string }>(meta, "admin.lookupOrderFulfillmentCard", { externalOrderId: orderCancelId })).data!;
  assert.equal(cancelCardOffered.packageStatus, "offered");
  assert.equal(cancelCardOffered.weaverNo, wCancel.weaverNo);
  await invokeCloud(meta, "admin.manageWeaverStatus", { userId: wMain.userId, acceptingOrders: true });

  stageLog.push({
    stage: "01-doudian-ingest-and-dispatch",
    ok: true,
    detail: { orderMainId, pkgMainId, wMain: wMain.weaverNo, orderCancelId, pkgCancelId, wCancel: wCancel.weaverNo, syncToast: stage1Ui.syncToast },
  });

  // === STAGE 2: 织女接单交图 -> 盲审 ===
  const accMain = (await invokeCloud<{ status: string }>(meta, "weaver.respondOffer", { packageId: pkgMainId, decision: "accept" }, { role: "mp-weaver", openid: wMain.openid })).data!;
  const accCancel = (await invokeCloud<{ status: string }>(meta, "weaver.respondOffer", { packageId: pkgCancelId, decision: "accept" }, { role: "mp-weaver", openid: wCancel.openid })).data!;
  assert.equal(accMain.status, "making");
  assert.equal(accCancel.status, "making");

  const subMain = (await invokeCloud<{ reviewId?: string; nextStatus?: string }>(meta, "weaver.submitFinishedWork", {
    packageId: pkgMainId,
    photoSlots: { frontOnScaleCard: "cloud://local/front-ok.png", sidePlumpness: "cloud://local/side-ok.png" },
    imageHashes: [`bf_f_${orderMainId}`, `bf_s_${orderMainId}`],
  }, { role: "mp-weaver", openid: wMain.openid })).data!;
  const subCancel = (await invokeCloud<{ reviewId?: string; nextStatus?: string }>(meta, "weaver.submitFinishedWork", {
    packageId: pkgCancelId,
    photoSlots: { frontOnScaleCard: "cloud://local/front-ok.png", sidePlumpness: "cloud://local/side-ok.png" },
    imageHashes: [`bf_f_${orderCancelId}`, `bf_s_${orderCancelId}`],
  }, { role: "mp-weaver", openid: wCancel.openid })).data!;
  assert.equal(subMain.nextStatus, "photo_review");
  assert(subMain.reviewId, "Expected pending reviewId for main package");
  assert.equal(subCancel.nextStatus, "photo_review");
  assert(subCancel.reviewId, "Expected pending reviewId for cancel-branch package");

  // Staff reviewer blind QC + negative guards
  const buyerForbidden = await invokeCloud(meta, "reviewer.login", { username: "rev_01", password: "123456" }, { role: "mp-buyer", openid: "oid_b_demo_01", allowError: true });
  assert.equal(buyerForbidden.ok, false);
  assert.equal(buyerForbidden.code, "FORBIDDEN");

  const revLogin = (await invokeCloud<{ token: string }>(meta, "reviewer.login", { username: "rev_01", password: "123456" }, { role: "mp-weaver", openid: "oid_staff_rev_01" })).data!;
  const revToken = revLogin.token;
  assert(revToken, "Expected reviewer login token");

  const pendingList = (await invokeCloud<{ pendingReviews: Array<Record<string, unknown>> }>(meta, "reviewer.listPending", { reviewerToken: revToken }, { role: "mp-weaver", openid: "oid_staff_rev_01" })).data!;
  const pendingItem = pendingList.pendingReviews.find((r) => r._id === subMain.reviewId);
  assert(pendingItem, `Pending review ${subMain.reviewId} missing from reviewer.listPending`);
  assert(!("weaverId" in pendingItem) && !("targetId" in pendingItem), "Blind QC violated on listPending: weaverId or targetId leaked");

  const pendingCard = (await invokeCloud<Record<string, unknown>>(meta, "reviewer.getCard", { reviewerToken: revToken, reviewId: subMain.reviewId }, { role: "mp-weaver", openid: "oid_staff_rev_01" })).data!;
  assert(!("weaverId" in pendingCard) && !("weaverNo" in pendingCard) && !("realName" in pendingCard), "Blind QC violated on getCard: weaver identity leaked");

  const shortDwell = await invokeCloud(meta, "reviewer.decide", { reviewerToken: revToken, reviewId: subMain.reviewId, verdict: "pass", dwellMs: 1200 }, { role: "mp-weaver", openid: "oid_staff_rev_01", allowError: true });
  assert.equal(shortDwell.ok, false);
  assert.equal(shortDwell.code, "VALIDATION_ERROR");

  const emptyReject = await invokeCloud(meta, "reviewer.decide", { reviewerToken: revToken, reviewId: subMain.reviewId, verdict: "reject", dwellMs: 2300, partTags: [] }, { role: "mp-weaver", openid: "oid_staff_rev_01", allowError: true });
  assert.equal(emptyReject.ok, false);
  assert.equal(emptyReject.code, "VALIDATION_ERROR");

  await invokeCloud(meta, "reviewer.decide", { reviewerToken: revToken, reviewId: subMain.reviewId, verdict: "exquisite", dwellMs: 2300 }, { role: "mp-weaver", openid: "oid_staff_rev_01" });
  await invokeCloud(meta, "reviewer.decide", { reviewerToken: revToken, reviewId: subCancel.reviewId, verdict: "pass", dwellMs: 2300 }, { role: "mp-weaver", openid: "oid_staff_rev_01" });

  const afterQcMain = (await invokeCloud<{ packageStatus?: string }>(meta, "admin.lookupOrderFulfillmentCard", { externalOrderId: orderMainId })).data!;
  assert.equal(afterQcMain.packageStatus, "awaiting_seal");

  stageLog.push({
    stage: "02-weaver-accept-submit-and-blind-qc",
    ok: true,
    detail: {
      mainReviewId: subMain.reviewId,
      cancelReviewId: subCancel.reviewId,
      blindRedactionVerified: true,
      guardsVerified: ["mp-buyer FORBIDDEN", "dwellMs<2000 VALIDATION_ERROR", "empty partTags VALIDATION_ERROR"],
      mainStatusAfterQc: afterQcMain.packageStatus,
    },
  });

  // === STAGE 3: 封袋与工作站发件 / 退单撤件 ===
  const bagMain = wMain.bagCodes[0]!;
  const bagCancel = wCancel.bagCodes[0]!;
  const sealMain = (await invokeCloud<{ status: string }>(meta, "weaver.sealAndSubmit", { packageId: pkgMainId, bagStickerCode: bagMain, sealedPhotoFileId: "cloud://local/front-ok.png" }, { role: "mp-weaver", openid: wMain.openid })).data!;
  const sealCancel = (await invokeCloud<{ status: string }>(meta, "weaver.sealAndSubmit", { packageId: pkgCancelId, bagStickerCode: bagCancel, sealedPhotoFileId: "cloud://local/front-ok.png" }, { role: "mp-weaver", openid: wCancel.openid })).data!;
  assert.equal(sealMain.status, "ready_to_ship");
  assert.equal(sealCancel.status, "ready_to_ship");

  const stage3DispatchUi = await runAdminUi<{ dispatchToast: string }>(`
    const task = await useTaskSpace(${JSON.stringify(meta.egoSpaces.admin)});
    const page = task.page("p1");
    await page.reload();
    await page.waitForFunction(() => !document.body.classList.contains("helper-offline"), undefined, { timeout: 15000 });
    await page.waitForTimeout(400);
    await openManualMenu(page);
    await page.click('#manualMenuPopover button[data-wave="dispatch_all"]');
    await page.waitForTimeout(400);
    const hasConfirm = await page.evaluate(() => Boolean(document.querySelector("#confirmModal[open] #btnCfmOk")));
    if (hasConfirm) await page.click("#confirmModal[open] #btnCfmOk");
    await page.waitForFunction(() => {
      const t = document.querySelector("#toastText")?.textContent || "";
      return t.includes("发件波次完成") && t.includes("回读运单");
    }, undefined, { timeout: 60000 });
    const dispatchToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    await page.waitForTimeout(400);
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "03-admin-dispatched-waybills.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ dispatchToast }), "utf8");
  `);
  screenshots.push("03-admin-dispatched-waybills.png");

  const mainWithTrack = await waitForCondition(async () => {
    const r = await invokeCloud<{ trackingNo?: string; packageStatus?: string }>(meta, "admin.lookupOrderFulfillmentCard", { externalOrderId: orderMainId });
    return r.data?.trackingNo ? r.data : null;
  }, { timeoutMs: 15_000, pollMs: 300, label: "main trackingNo uploaded" });
  const cancelWithTrack = await waitForCondition(async () => {
    const r = await invokeCloud<{ trackingNo?: string; packageStatus?: string }>(meta, "admin.lookupOrderFulfillmentCard", { externalOrderId: orderCancelId });
    return r.data?.trackingNo ? r.data : null;
  }, { timeoutMs: 15_000, pollMs: 300, label: "cancel-branch trackingNo uploaded" });
  const trackMain = mainWithTrack.trackingNo!;
  const trackCancel = cancelWithTrack.trackingNo!;

  // Weaver verifies physical waybill barcode (and rejects wrong trackingNo)
  const wrongTrack = await invokeCloud(meta, "weaver.reportTrackingNo", { packageId: pkgMainId, trackingNo: "YD000000000000" }, { role: "mp-weaver", openid: wMain.openid, allowError: true });
  assert.equal(wrongTrack.ok, false);
  assert.equal(wrongTrack.code, "VALIDATION_ERROR");
  const verifiedTrack = (await invokeCloud<{ labelVerifiedAt: number }>(meta, "weaver.reportTrackingNo", { packageId: pkgMainId, trackingNo: trackMain }, { role: "mp-weaver", openid: wMain.openid })).data!;
  assert(verifiedTrack.labelVerifiedAt > 0, "Expected labelVerifiedAt > 0");

  // 退单撤件 branch on orderCancelId (unpicked parcel + confirmed refund -> workstation cancels online send)
  await fetchJson(`${meta.twin.origin}/__chaos/seed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "merge",
      aftersales: [makeTwinAftersale({ aftersaleId: `AS_BF_${runId}`, orderId: orderCancelId, statusCode: 12, statusText: "退款成功" })],
      parcels: [
        makeTwinParcel({ orderId: orderCancelId, trackingNo: trackCancel, pickedUp: false, onlineSendTrackStatus: "wait_collect", buttons: ["cancel_online_send"] }),
      ],
    }),
  });
  const cancelSyncRes = await callWs(meta, "POST", "/api/workstation/sync-orders", { pullOnly: true });
  assert(cancelSyncRes.ok, `Workstation sync-orders for cancel-pickup failed: ${cancelSyncRes.rawText}`);

  const twinAfterCancel = (await fetchJson<{ cancelledTrackingNos: string[]; submittedOnlinePosts: unknown[] }>(`${meta.twin.origin}/__chaos/state`)).json;
  assert(twinAfterCancel.cancelledTrackingNos.includes(trackCancel), `Expected twin cancelledTrackingNos to include ${trackCancel}, got ${JSON.stringify(twinAfterCancel.cancelledTrackingNos)}`);
  assert(!twinAfterCancel.cancelledTrackingNos.includes(trackMain), `Main tracking ${trackMain} must NOT be cancelled`);

  const cancelCardFinal = (await invokeCloud<{ packageStatus?: string; aftersaleState?: string }>(meta, "admin.lookupOrderFulfillmentCard", { externalOrderId: orderCancelId })).data!;
  assert.equal(cancelCardFinal.packageStatus, "cancelled_made", `Expected cancelled_made, got ${JSON.stringify(cancelCardFinal)}`);

  const snapAfterCancel = readDbSnapshot(meta.cloud.dbFile);
  const cancelAcc = (snapAfterCancel.collections.weaverAccounts ?? []).find((a) => a.userId === wCancel.userId) as { yarnPoolBalanceFen?: number; payableBalanceFen?: number } | undefined;
  assert.equal(Number(cancelAcc?.yarnPoolBalanceFen ?? 0), 0, "Cancelled unpicked order must not accrue yarn");
  assert.equal(Number(cancelAcc?.payableBalanceFen ?? 0), 0, "Cancelled unpicked order must not accrue craft fee");

  stageLog.push({
    stage: "03-seal-workstation-ship-and-cancel",
    ok: true,
    detail: {
      bagMain,
      trackMain,
      labelVerifiedAt: verifiedTrack.labelVerifiedAt,
      bagCancel,
      trackCancel,
      twinCancelledTrackingNos: twinAfterCancel.cancelledTrackingNos,
      cancelBranchFinalStatus: cancelCardFinal.packageStatus,
      dispatchToast: stage3DispatchUi.dispatchToast,
    },
  });

  // === STAGE 4: 揽收入账毛线 (Mainline orderMainId) ===
  await fetchJson(`${meta.twin.origin}/__chaos/seed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "merge",
      parcels: [makeTwinParcel({ orderId: orderMainId, trackingNo: trackMain, pickedUp: true })],
      shippingBills: [makeTwinBill({ billId: `BILL_BF_${runId}`, trackingNo: trackMain, amountFen: 420 })],
    }),
  });

  const stage4Ui = await runAdminUi<{ reconcileToast: string }>(`
    const task = await useTaskSpace(${JSON.stringify(meta.egoSpaces.admin)});
    const page = task.page("p1");
    await openManualMenu(page);
    await page.click('#manualMenuPopover button[data-wave="reconcile"]');
    await page.waitForFunction(() => (document.querySelector("#toastText")?.textContent || "").includes("包裹与运费对账完成"), undefined, { timeout: 45000 });
    const reconcileToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    await page.waitForTimeout(300);
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "04-admin-pickup-reconciled.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ reconcileToast }), "utf8");
  `);
  screenshots.push("04-admin-pickup-reconciled.png");

  const snapAfterPickup = readDbSnapshot(meta.cloud.dbFile);
  const pkgAfterPickup = (snapAfterPickup.collections.orderPackages ?? []).find((p) => p._id === pkgMainId) as { status?: string } | undefined;
  assert.equal(pkgAfterPickup?.status, "shipped", `Expected shipped after pickup, got ${pkgAfterPickup?.status}`);
  const yarnEntry = (snapAfterPickup.collections.ledgerEntries ?? []).find((e) => e._id === `accrue_yarn:${pkgMainId}`) as { _id?: string; eventType?: string } | undefined;
  assert(yarnEntry && yarnEntry.eventType === "yarn_accrue_ship", `Missing accrue_yarn:${pkgMainId} entry on pickup`);
  const shipFeeEntry = (snapAfterPickup.collections.ledgerEntries ?? []).find((e) => e._id === `ship_fee:${pkgMainId}`);
  assert(shipFeeEntry, `Missing ship_fee:${pkgMainId} entry after bill reconcile`);
  const mainAccAfterPickup = (snapAfterPickup.collections.weaverAccounts ?? []).find((a) => a.userId === wMain.userId) as { yarnPoolBalanceFen?: number; payableBalanceFen?: number } | undefined;
  assert.equal(Number(mainAccAfterPickup?.yarnPoolBalanceFen ?? 0), 400, `Expected yarnPoolBalanceFen=400 on pickup, got ${mainAccAfterPickup?.yarnPoolBalanceFen}`);
  assert.equal(Number(mainAccAfterPickup?.payableBalanceFen ?? 0), 0, "Craft fee must NOT accrue before 7-day settlement");

  stageLog.push({
    stage: "04-pickup-yarn-accrual",
    ok: true,
    detail: {
      packageStatus: pkgAfterPickup?.status,
      yarnLedgerId: yarnEntry._id,
      yarnPoolBalanceFen: mainAccAfterPickup?.yarnPoolBalanceFen,
      payableBalanceFenBefore7d: mainAccAfterPickup?.payableBalanceFen,
      shippingBillFen: 420,
      reconcileToast: stage4Ui.reconcileToast,
    },
  });

  // === STAGE 5: 7 天计提与 14 天网银打款 ===
  // 5a. Confirm buyer signed in Admin UI (`csv` view)
  await runAdminUi(`
    const task = await useTaskSpace(${JSON.stringify(meta.egoSpaces.admin)});
    const page = task.page("p1");
    await openManualMenu(page);
    await page.click('#manualMenuPopover button[data-tab="csv"]');
    await page.waitForSelector(${JSON.stringify(`button[data-confirm-signed="${pkgMainId}"]`)}, { timeout: 10000 });
    await page.click(${JSON.stringify(`button[data-confirm-signed="${pkgMainId}"]`)});
    await page.waitForFunction((pid) => !document.querySelector(\`button[data-confirm-signed="\${pid}"]\`), ${JSON.stringify(pkgMainId)}, { timeout: 10000 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "05-admin-signed-confirmed.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");
  `);
  screenshots.push("05-admin-signed-confirmed.png");

  const snapSigned = readDbSnapshot(meta.cloud.dbFile);
  const pkgSigned = (snapSigned.collections.orderPackages ?? []).find((p) => p._id === pkgMainId) as { status?: string; signedAt?: number; settleEligibleAt?: number } | undefined;
  assert.equal(pkgSigned?.status, "signed");
  assert.equal(Number(pkgSigned?.settleEligibleAt) - Number(pkgSigned?.signedAt), 7 * 86_400_000, "Expected settleEligibleAt = signedAt + 7d");

  // 5b. Weaver binds bank card (AES-GCM encrypted)
  await invokeCloud(meta, "weaver.saveBankCard", {
    realName: wMain.realName,
    bankCardNo: "6214830099887766",
    bankName: "招商银行嘉兴分行",
  }, { role: "mp-weaver", openid: wMain.openid });

  // 5c. +8 days -> 7-day accrual (`cron.dailySettleAndReconcile`)
  await advanceClock(meta, 8 * 86_400_000);
  const snapAfter7d = readDbSnapshot(meta.cloud.dbFile);
  const pkgAfter7d = (snapAfter7d.collections.orderPackages ?? []).find((p) => p._id === pkgMainId) as { status?: string } | undefined;
  assert.equal(pkgAfter7d?.status, "settled_ready", `Expected settled_ready after +8d, got ${pkgAfter7d?.status}`);
  const accrueEntry = (snapAfter7d.collections.ledgerEntries ?? []).find((e) => e._id === `accrue:${pkgMainId}`) as { lines?: Array<{ accountCode: string }> } | undefined;
  assert(accrueEntry, `Missing accrue:${pkgMainId} entry after 7-day settlement`);
  assert(!(accrueEntry.lines ?? []).some((l) => l.accountCode === "LIAB_YARN_POOL"), "7-day accrue must NOT double-credit LIAB_YARN_POOL");
  const mainAccAfter7d = (snapAfter7d.collections.weaverAccounts ?? []).find((a) => a.userId === wMain.userId) as { yarnPoolBalanceFen?: number; payableBalanceFen?: number } | undefined;
  assert.equal(Number(mainAccAfter7d?.payableBalanceFen ?? 0), 2800, `Expected payableBalanceFen=2800 after 7d accrual, got ${mainAccAfter7d?.payableBalanceFen}`);
  assert.equal(Number(mainAccAfter7d?.yarnPoolBalanceFen ?? 0), 400, "yarnPoolBalanceFen should remain 400");

  // 5d. +6 more days (Day 14 semi-monthly payout cycle) -> Export bank payout CSV & confirm remittance in Admin UI
  await advanceClock(meta, 6 * 86_400_000);
  const payoutUi = await runAdminUi<{ batchId: string; settleToast: string }>(`
    const task = await useTaskSpace(${JSON.stringify(meta.egoSpaces.admin)});
    const page = task.page("p1");
    await page.goto(${JSON.stringify(adminUrl)});
    await page.waitForFunction(() => (document.querySelector("#btnOpenAuth")?.textContent || "").includes("账号"), undefined, { timeout: 15000 });
    await page.click('button[data-tab="settings"]');
    await page.waitForSelector('button[data-settings-sec="money"]', { timeout: 10000 });
    await page.click('button[data-settings-sec="money"]');
    await page.waitForSelector("#btnExportBankPayout", { timeout: 10000 });
    await page.click("#btnExportBankPayout");
    await page.waitForSelector("button[data-open-settle]", { timeout: 10000 });
    const batchId = await page.evaluate(() => document.querySelector("button[data-open-settle]")?.getAttribute("data-open-settle") || "");
    await page.click("button[data-open-settle]");
    await page.waitForSelector("#settlementModal[open] #btnSettleConfirm", { timeout: 10000 });
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "06-admin-bank-settlement-modal.png"))} });
    await page.click("#settlementModal[open] #btnSettleConfirm");
    await page.waitForFunction(() => !document.querySelector("#settlementModal[open]"), undefined, { timeout: 15000 });
    await page.waitForTimeout(300);
    const settleToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "07-admin-bank-payout-settled.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ batchId, settleToast }), "utf8");
  `);
  screenshots.push("06-admin-bank-settlement-modal.png", "07-admin-bank-payout-settled.png");
  assert(payoutUi.batchId, "Expected exported settlement batchId");

  // Redownload & archive bank payout CSV artifact and verify decrypted row + memo format
  const csvRes = (await invokeCloud<{ batchId: string; csvContent: string; payeeCount: number; totalAmountFen: number }>(meta, "admin.redownloadBankPayoutCsv", { batchId: payoutUi.batchId })).data!;
  fs.writeFileSync(path.join(outDir, "bank-payout.csv"), csvRes.csvContent, "utf8");
  assert(csvRes.csvContent.includes(wMain.realName), "Bank CSV missing main weaver realName");
  assert(csvRes.csvContent.includes("6214830099887766"), "Bank CSV missing decrypted bank card number");
  assert(csvRes.csvContent.includes("28.00"), "Bank CSV missing 28.00 craft fee");
  assert(csvRes.csvContent.includes(`${wMain.weaverNo}-`), "Bank CSV missing weaverShortCode-periodLabel memo");

  // Final reconciliation + double-entry ledger audit
  const finalReconcile = (await invokeCloud<{ mismatches?: string[] }>(meta, "cron.dailySettleAndReconcile", {}, { role: "internal" })).data!;
  assert.equal((finalReconcile.mismatches ?? []).length, 0, `Expected 0 reconcile mismatches, got ${JSON.stringify(finalReconcile)}`);

  const snapFinal = readDbSnapshot(meta.cloud.dbFile);
  const pkgFinal = (snapFinal.collections.orderPackages ?? []).find((p) => p._id === pkgMainId) as { status?: string; settledBatchId?: string } | undefined;
  assert.equal(pkgFinal?.status, "settled");
  assert.equal(pkgFinal?.settledBatchId, payoutUi.batchId);
  const mainAccFinal = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === wMain.userId) as { yarnPoolBalanceFen?: number; payableBalanceFen?: number } | undefined;
  assert.equal(Number(mainAccFinal?.payableBalanceFen ?? 0), 0, "payableBalanceFen must be 0 after payout");
  assert.equal(Number(mainAccFinal?.yarnPoolBalanceFen ?? 0), 400, "yarnPoolBalanceFen should stay 400");

  const ledgerAudit = verifyPersistedDoubleEntryLedger(meta.cloud.dbFile);
  assert.equal(ledgerAudit.unbalancedEntryIds.length, 0, `Unbalanced ledger entries: ${JSON.stringify(ledgerAudit.unbalancedEntryIds)}`);
  assert.equal(ledgerAudit.accountDrifts.length, 0, `Account drifts: ${JSON.stringify(ledgerAudit.accountDrifts)}`);
  assert.equal(ledgerAudit.negativeWalletCount, 0, "Negative wallet detected");
  assert.equal(ledgerAudit.totalDebitFen, ledgerAudit.totalCreditFen, "Total debit != total credit");

  stageLog.push({
    stage: "05-settle-7d-and-bank-payout-14d",
    ok: true,
    detail: {
      batchId: payoutUi.batchId,
      settleToast: payoutUi.settleToast,
      payableBeforePayoutFen: 2800,
      payableAfterPayoutFen: mainAccFinal?.payableBalanceFen,
      yarnPoolBalanceFen: mainAccFinal?.yarnPoolBalanceFen,
      finalPkgStatus: pkgFinal?.status,
      ledgerAudit,
    },
  });

  // Archive DB snapshot + service logs into evidence directory
  fs.copyFileSync(meta.cloud.dbFile, path.join(outDir, "db-snapshot.json"));
  for (const [src, name] of [
    [meta.twin.logFile, "twin.log"],
    [meta.cloud.logFile, "cloud.log"],
    [meta.workstation.logFile, "workstation.log"],
  ] as const) {
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(outDir, name));
  }

  const summary = {
    ok: true,
    runId,
    gitHead: meta.gitHead,
    elapsedMs: Date.now() - t0,
    artifactsDir: outDir,
    mainlineOrder: { externalOrderId: orderMainId, packageId: pkgMainId, weaverNo: wMain.weaverNo, trackingNo: trackMain, bagCode: bagMain },
    cancelBranchOrder: { externalOrderId: orderCancelId, packageId: pkgCancelId, weaverNo: wCancel.weaverNo, trackingNo: trackCancel, bagCode: bagCancel, finalStatus: cancelCardFinal.packageStatus },
    settlementBatchId: payoutUi.batchId,
    ledgerAudit,
    screenshots,
    stages: stageLog,
  };
  fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2), "utf8");
  console.log(JSON.stringify(summary, null, 2));
}

async function cmdCleanup(args: ParsedArgs): Promise<void> {
  const runId = argStr(args, "run-id", "local");
  const paths = getPaths(runId);
  const killed: Record<string, number | null> = { workstation: null, cloud: null, twin: null };
  let egoSpaces = { twin: `wxtz-bizflow-twin-${runId}`, admin: `wxtz-bizflow-admin-${runId}` };
  let wsToken = "";

  if (fs.existsSync(paths.stackFile)) {
    const meta = JSON.parse(fs.readFileSync(paths.stackFile, "utf8")) as StackMeta;
    egoSpaces = meta.egoSpaces ?? egoSpaces;
    wsToken = meta.workstation?.token ?? "";
    if (meta.workstation?.pid && (await terminatePid(meta.workstation.pid)).killed) killed.workstation = meta.workstation.pid;
    if (meta.cloud?.pid && (await terminatePid(meta.cloud.pid)).killed) killed.cloud = meta.cloud.pid;
    if (meta.twin?.pid && (await terminatePid(meta.twin.pid)).killed) killed.twin = meta.twin.pid;
  }

  const egoEnv = buildIsolatedEnv(process.env, wsToken ? { WXTZ_WORKSTATION_TOKEN: wsToken } : {}, `bizflow-cleanup-${runId}`);
  const closeAdminViaUse = await runEgoBrowserScript<{ closed: boolean }>(
    `const fs = await import("node:fs");
let closed = true;
try { const t = await useTaskSpace(${JSON.stringify(egoSpaces.admin)}); await t.finish({ keep: [] }); } catch { closed = false; }
fs.writeFileSync(OUT_FILE, JSON.stringify({ closed }), "utf8");`,
    { childEnv: egoEnv, timeoutMs: 15_000 },
  ).catch(() => ({ ok: false, data: undefined }));
  const closedAdmin = closeAdminViaUse.ok && closeAdminViaUse.data?.closed === true
    ? { closed: true, detail: `Finished '${egoSpaces.admin}' via useTaskSpace` }
    : await closeDedicatedEgoSpace(egoSpaces.admin, undefined, egoEnv).catch((e) => ({ closed: false, detail: String(e) }));
  const closedTwin = await closeDedicatedEgoSpace(egoSpaces.twin, egoSpaces.twin, egoEnv).catch((e) => ({ closed: false, detail: String(e) }));

  if (fs.existsSync(paths.baseDir)) fs.rmSync(paths.baseDir, { recursive: true, force: true });

  const artifactsIntact = fs.existsSync(paths.artifactsDir);
  const artifactFiles = artifactsIntact ? fs.readdirSync(paths.artifactsDir).sort() : [];
  console.log(JSON.stringify({
    ok: true,
    runId,
    killed,
    egoCleanup: { admin: closedAdmin, twin: closedTwin },
    scratchRemoved: !fs.existsSync(paths.baseDir),
    artifactsDir: paths.artifactsDir,
    artifactsIntact,
    artifactFiles,
  }, null, 2));
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  const sub = parsed._[0];
  if (sub === "launch") await cmdLaunch(parsed);
  else if (sub === "doctor") await cmdDoctor(parsed);
  else if (sub === "api") await cmdApi(parsed);
  else if (sub === "ws") await cmdWs(parsed);
  else if (sub === "twin") await cmdTwin(parsed);
  else if (sub === "clock") await cmdClock(parsed);
  else if (sub === "inspect") await cmdInspect(parsed);
  else if (sub === "run-mainline") await cmdRunMainline(parsed);
  else if (sub === "cleanup") await cmdCleanup(parsed);
  else {
    console.error("Usage: control-bizflow.ts <launch|doctor|api|ws|twin|clock|inspect|run-mainline|cleanup> --run-id <id> [options]");
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[control-bizflow] ERROR:`, err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

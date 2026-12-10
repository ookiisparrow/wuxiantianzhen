import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  collectLanIps,
  escapeHtml,
  handleHtmlPreviewRequest,
  readRequestBody,
  resolveSafeFile,
  sendStaticFile,
  writeFileAtomic,
} from "./preview-html.mjs";
import {
  ALL_COLLECTION_NAMES,
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  isTrustedCloudbaseHostname,
  type OrderDoc,
  type OrderPackageDoc,
  type PhotoReviewDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  createKuaidi100LogisticsPort,
  createMockExternalPorts,
  createWeChatOpenApiPorts,
  createWxPayV3PaymentPort,
  dispatchCloudAction,
  formatKuaidi100Ack,
  formatWxPayV3Ack,
  loadKuaidi100ConfigFromEnv,
  loadWeChatMiniAppConfigFromEnv,
  loadWxPayV3ConfigFromEnv,
  loadWxPayV3LegacyMerchantsFromEnv,
  normalizePemEnv,
  parseKuaidi100FormBody,
  requireAdminSession,
  signAdminJwt,
  type ApiResponse,
  type CloudRequestContext,
  type WebhookSecretsConfig,
  type WxPayWebhookVerifierKey,
} from "@wxtz/cloud";
import { seedDevBaseline } from "./dev/seed.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv: string[]) {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(a.slice(2), next);
      i++;
    } else {
      flags.set(a.slice(2), "true");
    }
  }
  return {
    port: Number(flags.get("port") ?? process.env.WXTZ_DEV_PORT ?? 3880),
    host: flags.get("host") ?? process.env.WXTZ_DEV_HOST ?? "0.0.0.0",
    dataDir: path.resolve(flags.get("data-dir") ?? path.join(REPO_ROOT, ".local-dev")),
    runId: flags.get("run-id") ?? "local",
    reset: flags.get("reset") === "true",
    strictAuth: flags.get("strict-auth") === "true",
    mockPorts: flags.get("mock-ports") === "true",
    autoCron: flags.get("auto-cron") === "true" || process.env.WXTZ_DEV_AUTO_CRON === "1",
  };
}

const ARGS = parseArgs(process.argv.slice(2));
const ADMIN_DIR = path.join(REPO_ROOT, "packages/admin");
const DEMO_GUIDES_DIR = path.join(REPO_ROOT, "packages/mp-weaver/assets/guides");
const UPLOAD_DIR = path.join(ARGS.dataDir, "uploads");
const DB_FILE = path.join(ARGS.dataDir, "db.json");
const INSTANCE_FILE = path.join(ARGS.dataDir, "instance.json");

export function resolveDevSecrets(env: NodeJS.ProcessEnv = process.env): { jwtSecret: string; internalKey: string } {
  const jwtSecret = env.WXTZ_ADMIN_JWT_SECRET?.trim() || crypto.randomBytes(32).toString("hex");
  const internalKey = env.WXTZ_INTERNAL_KEY?.trim() || crypto.randomBytes(32).toString("hex");
  return { jwtSecret, internalKey };
}

export function isPrivilegedDevAction(action: string): boolean {
  return /^(admin|cron|webhook)\./.test(String(action || "").trim());
}

export function isJsonContentType(contentTypeHeader: string | string[] | undefined): boolean {
  const raw = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader;
  if (typeof raw !== "string") return false;
  const mediaType = raw.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

export function isAllowedDevOrigin(
  originHeader: string | undefined,
  opts?: { lanIp?: string | null; extraAllowed?: string; allowedExtensionIds?: string },
): boolean {
  if (!originHeader) return true;
  const origin = originHeader.trim();
  if (!origin || origin === "null") return false;
  try {
    const u = new URL(origin);
    if (u.protocol === "chrome-extension:") {
      const allowedExtIds = (opts?.allowedExtensionIds ?? process.env.WXTZ_ALLOWED_EXTENSION_IDS ?? "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s) => /^[a-p]{32}$/.test(s));
      return allowedExtIds.includes(u.hostname.toLowerCase());
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]") return true;
    const extra = (opts?.extraAllowed ?? process.env.WXTZ_DEV_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (extra.includes(origin)) return true;
    if (u.protocol === "https:") {
      const extraHosts = extra
        .map((o) => { try { return new URL(o).hostname.toLowerCase(); } catch { return o.toLowerCase(); } })
        .filter(Boolean);
      return isTrustedCloudbaseHostname(u.hostname, extraHosts);
    }
    if (opts?.lanIp && u.protocol === "http:" && u.hostname === opts.lanIp) return true;
    return false;
  } catch {
    return false;
  }
}

function readLocalWorkstationToken(): string {
  const envTok = process.env.WXTZ_WORKSTATION_TOKEN?.trim();
  if (envTok) return envTok;
  const candidates = [
    path.join(os.homedir(), ".wuxiantianzhen", "workstation-state.json"),
    path.join(REPO_ROOT, ".local-dev", "workstation-state.json"),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      const cfg = isPlainRecord(parsed.config) ? parsed.config : {};
      const tok =
        nonEmptyStr(parsed.workstationToken) ||
        nonEmptyStr(parsed.authToken) ||
        nonEmptyStr(parsed.token) ||
        nonEmptyStr(cfg.workstationToken) ||
        nonEmptyStr(cfg.authToken);
      if (tok) return tok;
    } catch {}
  }
  return "";
}

function readConfiguredCloudApiUrl(): string {
  const fromEnv = process.env.WXTZ_CLOUD_API_URL?.trim();
  if (fromEnv && /^https?:\/\//i.test(fromEnv)) return fromEnv;
  const envFile = path.join(REPO_ROOT, ".env.cloud.local");
  try {
    if (!fs.existsSync(envFile)) return "";
    for (const rawLine of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const m = /^WXTZ_CLOUD_API_URL\s*=\s*(.+)$/.exec(line);
      if (m) {
        const val = m[1]!.trim().replace(/^["']|["']$/g, "");
        if (/^https?:\/\//i.test(val)) return val;
      }
    }
  } catch {}
  return "";
}

const DEV_SECRETS = resolveDevSecrets(process.env);
const JWT_SECRET = DEV_SECRETS.jwtSecret;
const BANK_CRYPTO_SECRET = process.env.WXTZ_BANK_CRYPTO_KEY ?? "wxtz-local-dev-bank-aes-key-2026-min32chars";
const INTERNAL_KEY = DEV_SECRETS.internalKey;

const KD100_CONFIG = ARGS.mockPorts ? null : loadKuaidi100ConfigFromEnv(process.env);
const KD100_SALT = KD100_CONFIG?.webhookSalt ?? process.env.WXTZ_KD100_SALT?.trim();
const WXPAY_CONFIG = ARGS.mockPorts ? null : loadWxPayV3ConfigFromEnv(process.env);
const WX_OPEN_CONFIG = ARGS.mockPorts ? null : loadWeChatMiniAppConfigFromEnv(process.env);
const WXPAY_PLATFORM_PUB_PEM = normalizePemEnv(process.env.WXTZ_WXPAY_PLATFORM_PUB_PEM);
const WXPAY_API_V3_KEY = process.env.WXTZ_WXPAY_API_V3_KEY?.trim() || undefined;
const WXPAY_MCH_ID = WXPAY_CONFIG?.mchId ?? process.env.WXTZ_WXPAY_MCH_ID?.trim() ?? undefined;
const LEGAL_ENTITY_ID = process.env.WXTZ_LEGAL_ENTITY_ID?.trim() || undefined;
const ADMIN_PASSCODE = process.env.WXTZ_ADMIN_PASSCODE;
const ALLOW_LAN_ADMIN = process.env.WXTZ_ALLOW_LAN_ADMIN === "1";
const MAX_BODY_BYTES = 20 * 1024 * 1024;

let GIT_HEAD = "unknown";
try { GIT_HEAD = execSync("git rev-parse --short HEAD", { cwd: REPO_ROOT, encoding: "utf8" }).trim(); } catch { }

class HttpRequestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const isLoopback = (addr?: string): boolean => addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
const isDevControlPath = (p: string): boolean => p === "/dev" || p === "/__doctor" || p.startsWith("/__dev/") || p === "/api/issues-notes";
const isPlainRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const nonEmptyStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const reqOrigin = (req: http.IncomingMessage): string => `http://${req.headers.host || `127.0.0.1:${ARGS.port}`}`;

function readBearerToken(headers?: http.IncomingHttpHeaders): string | undefined {
  const raw = headers?.authorization;
  const val = Array.isArray(raw) ? raw[0] : raw;
  const match = typeof val === "string" ? /^Bearer\s+(.+)$/i.exec(val.trim()) : null;
  return match?.[1]?.trim() || undefined;
}

function decodePathOrThrow(raw: string, message: string): string {
  try { return decodeURIComponent(raw); } catch {
    throw new HttpRequestError(400, ERROR_CODES.VALIDATION_ERROR, message);
  }
}

function createDevPorts() {
  const p = createMockExternalPorts();
  if (KD100_CONFIG) p.logistics = createKuaidi100LogisticsPort(KD100_CONFIG);
  if (WXPAY_CONFIG) p.payment = createWxPayV3PaymentPort(WXPAY_CONFIG);
  if (WX_OPEN_CONFIG) {
    const wx = createWeChatOpenApiPorts(WX_OPEN_CONFIG, { smsFallback: p.notify.sendUrgentSms });
    p.identity = wx.identity;
    p.contentSec = wx.contentSec;
    p.notify = wx.notify;
    p.shipping = wx.shipping;
  }
  return p;
}

let db = new InMemoryDb();
let ports = createDevPorts();
let adminToken = "";
let adminTokenExpMs = 0;
let adminTokenCacheKey = "";
let timeOffsetMs = 0;
let persistChain: Promise<Record<string, number>> = Promise.resolve({});

const clock = (): number => Date.now() + timeOffsetMs;

function signCurrentAdminToken(force = false): string {
  const nowMs = clock();
  const cacheKey = `${JWT_SECRET}|${ADMIN_PASSCODE ?? ""}`;
  if (!force && adminToken && adminTokenCacheKey === cacheKey && adminTokenExpMs - nowMs > DAY_MS) {
    return adminToken;
  }
  const expMs = nowMs + 30 * DAY_MS;
  adminToken = signAdminJwt({ sub: "usr_admin_local", role: "admin", exp: expMs }, JWT_SECRET);
  adminTokenExpMs = expMs;
  adminTokenCacheKey = cacheKey;
  return adminToken;
}

function portModes(): Record<string, string> {
  const wxApps = WX_OPEN_CONFIG
    ? [WX_OPEN_CONFIG.buyer ? "buyer" : null, WX_OPEN_CONFIG.weaver ? "weaver" : null].filter(Boolean).join("+")
    : "";
  return {
    logistics: KD100_CONFIG ? `kuaidi100 (${KD100_CONFIG.borderUrl})` : "mock",
    payment: WXPAY_CONFIG ? `wxpay v3 (${WXPAY_CONFIG.baseUrl})` : "mock (simulate via /dev)",
    identity: WX_OPEN_CONFIG
      ? `wechat openapi (${wxApps})${ARGS.strictAuth ? "" : " + plaintext phone allowed"}`
      : ARGS.strictAuth ? "mock phoneCode only" : "mock + plaintext phone allowed",
    notify: WX_OPEN_CONFIG ? `wechat subscribe (${wxApps}) + mock sms` : "mock",
    contentSec: WX_OPEN_CONFIG ? `wechat secCheck (${wxApps})` : "mock",
  };
}

function configuredWebhookSecrets(): WebhookSecretsConfig | undefined {
  const legacy = WXPAY_CONFIG?.legacyMerchants ?? (ARGS.mockPorts ? [] : loadWxPayV3LegacyMerchantsFromEnv(process.env));
  const wxpayLegacyKeys: WxPayWebhookVerifierKey[] = legacy.flatMap((m) =>
    m.platformPublicKeyPem && m.apiV3Key
      ? [{ mchId: m.mchId, ...(m.serial ? { serial: m.serial } : {}), platformPublicKeyPem: m.platformPublicKeyPem, apiV3Key: m.apiV3Key }]
      : [],
  );
  if (!KD100_SALT && !WXPAY_PLATFORM_PUB_PEM && !WXPAY_API_V3_KEY && wxpayLegacyKeys.length === 0) return undefined;
  return {
    kuaidi100Salt: KD100_SALT,
    wxpayPlatformPublicKeyPem: WXPAY_PLATFORM_PUB_PEM || undefined,
    wxpayApiV3Key: WXPAY_API_V3_KEY,
    ...(wxpayLegacyKeys.length > 0 ? { wxpayLegacyKeys } : {}),
  };
}

function makeMediaResolvers(origin: string): Pick<CloudRequestContext, "resolveMediaUrl" | "resolveMediaUrls"> {
  const resolveMediaUrl = async (fileId: string): Promise<string> =>
    fileId.startsWith("cloud://local/")
      ? `${origin}/__dev/demo/${encodeURIComponent(fileId.slice("cloud://local/".length).replace(/^\/+/, ""))}`
      : fileId;
  const resolveMediaUrls = async (fileIds: readonly string[]): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const fid of new Set(fileIds)) {
      if (fid) out[fid] = await resolveMediaUrl(fid);
    }
    return out;
  };
  return { resolveMediaUrl, resolveMediaUrls };
}

function baseCtx(origin?: string): Omit<CloudRequestContext, "invocationSource"> {
  return {
    db, ports, adminJwtSecret: JWT_SECRET, adminPasscode: ADMIN_PASSCODE, bankCryptoSecret: BANK_CRYPTO_SECRET,
    webhookSecrets: configuredWebhookSecrets(), wxpayMchId: WXPAY_MCH_ID, legalEntityId: LEGAL_ENTITY_ID,
    ...makeMediaResolvers(origin || `http://127.0.0.1:${ARGS.port}`),
    nowUtcMs: clock(),
  };
}

async function flushDb(): Promise<Record<string, number>> {
  const collections: Record<string, unknown[]> = {};
  const counts: Record<string, number> = {};
  for (const col of ALL_COLLECTION_NAMES) {
    const docs = await db.find(col, () => true);
    collections[col] = docs;
    counts[col] = docs.length;
  }
  writeFileAtomic(
    DB_FILE,
    JSON.stringify({ updatedAt: new Date().toISOString(), runId: ARGS.runId, gitHead: GIT_HEAD, timeOffsetMs, counts, collections, portLogs: ports.logs }, null, 2),
  );
  return counts;
}

const persistDb = (): Promise<Record<string, number>> => (persistChain = persistChain.then(flushDb, flushDb));

async function hydrateDbFromDisk(): Promise<boolean> {
  if (!fs.existsSync(DB_FILE)) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf8")) as { collections?: Record<string, Array<{ _id: string }>>; timeOffsetMs?: number };
    if (!raw?.collections || typeof raw.collections !== "object") return false;
    const nextDb = new InMemoryDb();
    for (const col of ALL_COLLECTION_NAMES) {
      for (const doc of raw.collections[col] ?? []) {
        if (doc && typeof doc._id === "string") await nextDb.put(col, doc);
      }
    }
    db = nextDb;
    timeOffsetMs = Number(raw.timeOffsetMs ?? 0) || 0;
    return true;
  } catch {
    return false;
  }
}

function resetToSeed(): Promise<Record<string, number>> {
  const run = async (): Promise<Record<string, number>> => {
    db = new InMemoryDb();
    ports = createDevPorts();
    timeOffsetMs = 0;
    await seedDevBaseline(db, { nowUtcMs: clock(), bankCryptoSecret: BANK_CRYPTO_SECRET });
    signCurrentAdminToken();
    return flushDb();
  };
  return (persistChain = persistChain.then(run, run));
}

const CRON_ACTIONS = [
  "cron.dispatchTick",
  "cron.fiveMinuteWatchdog",
  "cron.dailySettleAndReconcile",
  "cron.dailyDueAndStockAlert",
  "cron.weeklyGovernance",
] as const;

const runCron = (action: string): Promise<ApiResponse> =>
  dispatchCloudAction({ ...baseCtx(), invocationSource: "timer" }, action, {});

async function advanceTime(ms: number): Promise<Record<string, ApiResponse>> {
  timeOffsetMs += ms;
  signCurrentAdminToken();
  const ran: Record<string, ApiResponse> = {
    "cron.dispatchTick": await runCron("cron.dispatchTick"),
    "cron.fiveMinuteWatchdog": await runCron("cron.fiveMinuteWatchdog"),
  };
  if (ms >= HOUR_MS) ran["cron.dailyDueAndStockAlert"] = await runCron("cron.dailyDueAndStockAlert");
  if (ms >= DAY_MS) ran["cron.dailySettleAndReconcile"] = await runCron("cron.dailySettleAndReconcile");
  if (ms >= 7 * DAY_MS) ran["cron.weeklyGovernance"] = await runCron("cron.weeklyGovernance");
  return ran;
}

async function readRawBody(req: http.IncomingMessage): Promise<string> {
  try {
    return await readRequestBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof Error && "status" in err && err.status === 413) {
      throw new HttpRequestError(413, ERROR_CODES.VALIDATION_ERROR, `请求体超过大小限制（最大 ${Math.round(MAX_BODY_BYTES / 1024 / 1024)}MB）`);
    }
    throw err;
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req)).trim();
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) throw new HttpRequestError(400, ERROR_CODES.VALIDATION_ERROR, "请求体必须是合法 JSON 对象");
    return parsed;
  } catch (err) {
    if (err instanceof HttpRequestError) throw err;
    throw new HttpRequestError(400, ERROR_CODES.VALIDATION_ERROR, "请求体必须是合法 JSON 对象");
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function replyAction(req: http.IncomingMessage, res: http.ServerResponse, apiRes: ApiResponse): Promise<void> {
  await persistDb();
  sendJson(res, 200, rewriteLocalCloudUrls(apiRes, reqOrigin(req)));
}

function resolveLocalDemoAssetPath(rawName: string): string {
  const lower = path.basename(rawName).toLowerCase();
  const isBad = lower.includes("bad");
  const isSide = lower.includes("side");
  return path.join(DEMO_GUIDES_DIR, isSide ? (isBad ? "side-bad.png" : "side-ok.png") : isBad ? "front-bad.png" : "front-ok.png");
}

function rewriteLocalCloudUrls<T>(value: T, origin: string): T {
  if (typeof value === "string") {
    return (
      value.startsWith("cloud://local/")
        ? `${origin}/__dev/demo/${encodeURIComponent(value.slice("cloud://local/".length).replace(/^\/+/, ""))}`
        : value
    ) as unknown as T;
  }
  if (Array.isArray(value)) {
    let copy: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const next = rewriteLocalCloudUrls(value[i], origin);
      if (next !== value[i]) {
        if (!copy) copy = value.slice();
        copy[i] = next;
      }
    }
    return (copy ?? value) as unknown as T;
  }
  if (isPlainRecord(value)) {
    const rec: Record<string, unknown> = value;
    let copy: Record<string, unknown> | null = null;
    for (const [k, orig] of Object.entries(rec)) {
      const next = rewriteLocalCloudUrls(orig, origin);
      if (next !== orig) {
        if (!copy) copy = { ...rec };
        copy[k] = next;
      }
    }
    return (copy ?? value) as unknown as T;
  }
  return value;
}

const httpStatusForCode = (code: string): number =>
  code === ERROR_CODES.FORBIDDEN ? 403 : code === ERROR_CODES.VALIDATION_ERROR ? 400 : code === ERROR_CODES.NOT_FOUND ? 404 : 500;

const DESIGN_ALIASES: Record<string, string> = {
  "/design/weaver-funnel": "design/weaver-funnel-prototype.html",
  "/design/weaver-funnel-v2": "design/weaver-funnel-prototype-v2.html",
  "/design/weaver-funnel-v3": "design/weaver-funnel-prototype-v3.html",
};

function renderDevPanelHtml(lanIp: string | null): string {
  const lanHint = lanIp ? `http://${lanIp}:${ARGS.port}/wxtz-api` : "未检测到局域网 IP";
  const modes = Object.entries(portModes()).map(([k, v]) => `<span><code>${escapeHtml(k)}</code> ${escapeHtml(v)}</span>`).join("");
  const cronBtns = CRON_ACTIONS.map((a) => `<button onclick="runCron('${a}')">${escapeHtml(a.replace("cron.", ""))}</button>`).join("");
  const dbRel = escapeHtml(path.relative(REPO_ROOT, DB_FILE) || DB_FILE);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>无限天真 · 本机联调控制台</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #f5f6f8; color: #1f2633; margin: 0; padding: 20px; }
    .wrap { max-width: 980px; margin: 0 auto; display: grid; gap: 14px; }
    .card { background: #fff; border: 1px solid #e3e6ec; border-radius: 12px; padding: 16px; }
    h1 { margin: 0 0 6px; font-size: 20px; } h2 { margin: 0 0 10px; font-size: 16px; }
    .muted { color: #5e6675; font-size: 13px; margin: 0 0 10px; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .modes { display: grid; gap: 4px; font-size: 13px; }
    button { min-height: 44px; touch-action: manipulation; background: #293b63; color: #fff; border: 0; border-radius: 8px; padding: 8px 14px; font-size: 14px; cursor: pointer; }
    button.ghost { background: #e9ecf2; color: #293b63; } button.danger { background: #a33a32; }
    input, select { min-height: 44px; box-sizing: border-box; border: 1px solid #cfd4dd; border-radius: 8px; padding: 7px 10px; font-size: 14px; }
    pre { background: #151a24; color: #e8ebf1; padding: 12px; border-radius: 8px; font-size: 12px; overflow: auto; max-height: 320px; }
    code { background: #eef0f4; padding: 2px 6px; border-radius: 4px; font-size: 12px; } a { color: #293b63; font-weight: 600; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>本机联调控制台</h1>
      <p class="muted">数据文件 <code>${dbRel}</code> · <a href="/">运营总控台</a> · <a href="/preview">HTML 预览目录</a></p>
      <div class="row"><span>本机 API <code>http://127.0.0.1:${ARGS.port}/wxtz-api</code></span><span>真机 API <code>${escapeHtml(lanHint)}</code></span></div>
      <h2 style="margin-top:12px">外部接口</h2><div class="modes">${modes}</div>
    </div>
    <div class="card">
      <h2>时间快进 <span id="clock" class="muted"></span></h2>
      <p class="muted">快进后自动补跑期间应触发的定时任务（派单、巡检、每日结款与对账等）。</p>
      <div class="row">
        <button onclick="advance(2*3600e3)">+2 小时</button><button onclick="advance(30*3600e3)">+30 小时</button>
        <button onclick="advance(7*86400e3)">+7 天</button><button onclick="advance(14*86400e3)">+14 天</button>
        <button class="ghost" onclick="resetClock()">回到真实时间</button>
      </div>
    </div>
    <div class="card"><h2>定时任务</h2><div class="row">${cronBtns}</div></div>
    <div class="card">
      <h2>模拟外部回调</h2>
      <div class="row" style="margin-bottom:8px"><input id="wxOrderId" placeholder="待支付 orderId" style="width:260px" /><button onclick="simWxPay()">模拟微信支付成功</button></div>
      <div class="row">
        <input id="kdPkgId" placeholder="packageId" style="width:220px" />
        <select id="kdState"><option value="picked_up">picked_up 已取件</option><option value="settled_fee">settled_fee 已结算</option><option value="signed">signed 已签收</option><option value="pickup_failed">pickup_failed 揽货失败</option><option value="lost">lost 丢件</option></select>
        <button onclick="simKd100()">触发快递100回调</button>
      </div>
    </div>
    <div class="card">
      <h2>数据</h2>
      <div class="row" style="margin-bottom:8px"><button class="ghost" onclick="refreshState()">刷新摘要</button><button class="danger" onclick="resetDb()">重置为种子数据</button></div>
      <pre id="out">…</pre>
    </div>
  </div>
  <script>
    const out = document.getElementById("out");
    async function postJson(url, body) {
      const j = await (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) })).json();
      out.textContent = JSON.stringify(j, null, 2); showClock(); return j;
    }
    async function showClock() {
      const j = await (await fetch("/__dev/time")).json();
      document.getElementById("clock").textContent = "模拟时间 " + new Date(j.nowUtcMs).toLocaleString("zh-CN") + (j.offsetMs ? "（已快进 " + Math.round(j.offsetMs / 3600e3) + " 小时）" : "");
    }
    const runCron = (action) => postJson("/__dev/cron", { action });
    const advance = (advanceMs) => postJson("/__dev/time", { advanceMs });
    const resetClock = () => postJson("/__dev/time", { reset: true });
    const simWxPay = () => { const orderId = document.getElementById("wxOrderId").value.trim(); orderId ? postJson("/__dev/simulate-wxpay", { orderId }) : (out.textContent = "请先填写 orderId"); };
    const simKd100 = () => { const packageId = document.getElementById("kdPkgId").value.trim(); packageId ? postJson("/__dev/simulate-kuaidi100", { packageId, state: document.getElementById("kdState").value }) : (out.textContent = "请先填写 packageId"); };
    const refreshState = async () => { out.textContent = JSON.stringify(await (await fetch("/__dev/state")).json(), null, 2); showClock(); };
    const resetDb = () => { if (confirm("确认清空并重建种子数据？")) postJson("/__dev/reset", {}); };
    refreshState();
  </script>
</body>
</html>`;
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, lanIp: string | null): Promise<void> {
  let url: URL;
  try { url = new URL(req.url ?? "/", `http://127.0.0.1:${ARGS.port}`); } catch {
    return sendJson(res, 400, { ok: false, code: ERROR_CODES.VALIDATION_ERROR, message: "Malformed request URL" });
  }
  const p = url.pathname;
  const cleanPath = p.replace(/\/+$/, "");
  const isGetOrHead = req.method === "GET" || req.method === "HEAD";

  if (isDevControlPath(p) && !ALLOW_LAN_ADMIN && !isLoopback(req.socket?.remoteAddress)) {
    return sendJson(res, 403, {
      ok: false, code: ERROR_CODES.FORBIDDEN,
      message: "开发控制接口仅允许本机回环访问（如需局域网开放请设置 WXTZ_ALLOW_LAN_ADMIN=1）",
    });
  }

  if (req.method === "POST" && (p === "/wxtz-api" || p === "/api/issues-notes" || p.startsWith("/__dev/"))) {
    if (!isJsonContentType(req.headers["content-type"])) {
      return sendJson(res, 415, {
        ok: false,
        code: ERROR_CODES.VALIDATION_ERROR,
        message: "POST 请求必须使用 Content-Type: application/json",
      });
    }
  }

  if (req.method === "GET" && (cleanPath === "/health" || cleanPath === "/wxtz-api/health")) {
    return sendJson(res, 200, { ok: true, service: "wxtz-api" });
  }
  if (req.method === "GET" && p === "/dev") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(renderDevPanelHtml(lanIp));
    return;
  }
  if (isGetOrHead && DESIGN_ALIASES[p]) {
    const match = resolveSafeFile(REPO_ROOT, DESIGN_ALIASES[p]!);
    if (match) { sendStaticFile(req, res, match.filePath, match.stat); return; }
  }
  if (handleHtmlPreviewRequest(req, res, { repoRoot: REPO_ROOT, port: ARGS.port, indexPaths: ["/preview", "/preview/"] })) return;

  if (req.method === "GET" && p === "/__doctor") {
    return sendJson(res, 200, {
      ok: true, service: "wxtz-dev-server", runId: ARGS.runId, pid: process.pid, port: ARGS.port,
      dataDir: ARGS.dataDir, gitHead: GIT_HEAD, strictAuth: ARGS.strictAuth,
      ports: portModes(), timeOffsetMs, counts: await persistDb(),
    });
  }

  if (req.method === "GET" && p === "/__dev/workstation-token") {
    if (!isLoopback(req.socket?.remoteAddress)) {
      return sendJson(res, 403, { ok: false, code: ERROR_CODES.FORBIDDEN, message: "工作站令牌仅允许本机回环获取" });
    }
    const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    if (originHeader && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(originHeader)) {
      return sendJson(res, 403, { ok: false, code: ERROR_CODES.FORBIDDEN, message: "工作站令牌仅允许本机同源获取" });
    }
    const fetchSite = typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"].trim().toLowerCase() : "";
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      return sendJson(res, 403, { ok: false, code: ERROR_CODES.FORBIDDEN, message: "禁止跨站读取工作站令牌" });
    }
    const bearer = readBearerToken(req.headers);
    try {
      await requireAdminSession(
        {
          db,
          ports,
          adminToken: bearer,
          adminJwtSecret: JWT_SECRET,
          adminPasscode: ADMIN_PASSCODE,
          invocationSource: "http_gateway",
        },
        clock(),
      );
    } catch {
      return sendJson(res, 403, { ok: false, code: ERROR_CODES.FORBIDDEN, message: "需要有效的管理员 Bearer JWT 才能获取工作站令牌" });
    }
    return sendJson(res, 200, { ok: true, token: readLocalWorkstationToken() });
  }

  if (req.method === "POST" && p === "/__dev/restart-workstation") {
    if (!isLoopback(req.socket?.remoteAddress)) {
      return sendJson(res, 403, { ok: false, code: ERROR_CODES.FORBIDDEN, message: "仅允许本机回环重启本机助手" });
    }
    const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    if (originHeader && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(originHeader)) {
      return sendJson(res, 403, { ok: false, code: ERROR_CODES.FORBIDDEN, message: "仅允许本机同源重启本机助手" });
    }
    const fetchSite = typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"].trim().toLowerCase() : "";
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      return sendJson(res, 403, { ok: false, code: ERROR_CODES.FORBIDDEN, message: "禁止跨站重启本机助手" });
    }
    const bearer = readBearerToken(req.headers);
    try {
      await requireAdminSession(
        {
          db,
          ports,
          adminToken: bearer,
          adminJwtSecret: JWT_SECRET,
          adminPasscode: ADMIN_PASSCODE,
          invocationSource: "http_gateway",
        },
        clock(),
      );
    } catch {
      return sendJson(res, 403, { ok: false, code: ERROR_CODES.FORBIDDEN, message: "需要有效的本地管理员凭证才能重启助手" });
    }
    try {
      await new Promise<void>((resolve, reject) => {
        execFile(
          process.execPath,
          [path.join(REPO_ROOT, "scripts", "manage-daemons.mjs"), "restart", "workstation"],
          { cwd: REPO_ROOT, timeout: 25_000 },
          (err) => (err ? reject(err) : resolve()),
        );
      });
      return sendJson(res, 200, { ok: true, message: "本机助手已重启在线" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return sendJson(res, 500, { ok: false, message: `重启本机助手失败：${msg.slice(0, 180)}` });
    }
  }

  if (req.method === "GET" && p === "/__dev/bootstrap") {
    const counts = await persistDb();
    const freshToken = signCurrentAdminToken();
    const reqHost = req.headers.host || `127.0.0.1:${ARGS.port}`;
    const origin = /^localhost(:\d+)?$/i.test(reqHost)
      ? `http://localhost:${ARGS.port}`
      : /^127\.0\.0\.1(:\d+)?$/.test(reqHost)
        ? `http://127.0.0.1:${ARGS.port}`
        : `http://${reqHost}`;
    return sendJson(res, 200, {
      ok: true, mode: "local-dev", apiUrl: `${origin}/wxtz-api`,
      cloudApiUrl: readConfiguredCloudApiUrl() || null,
      lanApiUrl: lanIp ? `http://${lanIp}:${ARGS.port}/wxtz-api` : null,
      devPanelUrl: `${origin}/dev`, adminToken: freshToken, ports: portModes(), counts,
    });
  }

  if (req.method === "GET" && p === "/__dev/state") {
    const [counts, orders, pkgs, reviews] = await Promise.all([
      persistDb(),
      db.find<OrderDoc>(COLLECTIONS.ORDERS, () => true),
      db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true),
      db.find<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, () => true),
    ]);
    return sendJson(res, 200, {
      ok: true, nowUtcMs: clock(), timeOffsetMs, counts,
      recentOrders: orders.slice(-10).map((o) => ({ _id: o._id, status: o.status, totalPaidFen: o.totalPaidFen })),
      packages: pkgs.map((x) => ({ _id: x._id, status: x.status, assignedWeaverId: x.assignedWeaverId, queueSeq: x.queueSeq })),
      reviews: reviews.map((r) => ({ _id: r._id, targetId: r.targetId, status: r.status, voteCount: r.voteCount })),
    });
  }

  if (p === "/__dev/time") {
    if (req.method === "GET") return sendJson(res, 200, { ok: true, nowUtcMs: clock(), offsetMs: timeOffsetMs });
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      if (body.reset) {
        timeOffsetMs = 0;
        const freshToken = signCurrentAdminToken();
        await persistDb();
        return sendJson(res, 200, { ok: true, nowUtcMs: clock(), offsetMs: 0, adminToken: freshToken });
      }
      const ms = Number(body.advanceMs);
      if (!Number.isFinite(ms) || ms <= 0 || ms > 60 * DAY_MS) {
        return sendJson(res, 400, { ok: false, message: "advanceMs 须为 1 到 60 天之间的毫秒数" });
      }
      const crons = await advanceTime(ms);
      await persistDb();
      return sendJson(res, 200, { ok: true, nowUtcMs: clock(), offsetMs: timeOffsetMs, adminToken, crons });
    }
  }

  if (req.method === "POST" && p === "/__dev/simulate-wxpay") {
    const body = await readJsonBody(req);
    return replyAction(
      req, res,
      await dispatchCloudAction({ ...baseCtx(), invocationSource: "internal", webhookSecrets: undefined }, "webhook.wxpay", {
        orderId: String(body.orderId ?? "").trim(),
        wxTransactionId: `WX_LOCAL_${Date.now()}`,
      }),
    );
  }

  if (req.method === "POST" && p === "/__dev/simulate-kuaidi100") {
    const body = await readJsonBody(req);
    return replyAction(
      req, res,
      await dispatchCloudAction({ ...baseCtx(), invocationSource: "internal", webhookSecrets: undefined }, "webhook.kuaidi100", {
        packageId: String(body.packageId ?? "").trim(),
        state: String(body.state ?? "picked_up"),
        trackingNo: body.trackingNo ? String(body.trackingNo) : `ZT_LOCAL_${Date.now()}`,
        shippingCostFen: body.shippingCostFen !== undefined ? Number(body.shippingCostFen) : 550,
      }),
    );
  }

  if (req.method === "POST" && p === "/__dev/cron") {
    const body = await readJsonBody(req);
    return replyAction(req, res, await runCron(String(body.action ?? "")));
  }

  if (req.method === "POST" && p === "/__dev/reset") {
    return sendJson(res, 200, { ok: true, reset: true, adminToken, counts: await resetToSeed() });
  }

  if (req.method === "POST" && p === "/__dev/upload") {
    const body = await readJsonBody(req);
    const ext = path.extname(String(body.fileName || "photo.jpg")).toLowerCase();
    const outName = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${[".jpg", ".jpeg", ".png", ".webp"].includes(ext) ? ext : ".jpg"}`;
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const b64 = String(body.base64 || "").replace(/^data:[^;]+;base64,/, "");
    fs.writeFileSync(path.join(UPLOAD_DIR, outName), b64 ? Buffer.from(b64, "base64") : Buffer.from("wxtz-placeholder"));
    return sendJson(res, 200, { ok: true, fileID: `${reqOrigin(req)}/__dev/uploads/${outName}` });
  }

  if (isGetOrHead && p.startsWith("/__dev/uploads/")) {
    const base = path.basename(decodePathOrThrow(p.slice("/__dev/uploads/".length), "Malformed upload path"));
    if (base && base !== "." && base !== "..") {
      const match = resolveSafeFile(UPLOAD_DIR, base);
      if (match) { sendStaticFile(req, res, match.filePath, match.stat); return; }
    }
  }

  if (isGetOrHead && p.startsWith("/__dev/demo/")) {
    const name = decodePathOrThrow(p.slice("/__dev/demo/".length), "Malformed demo asset path");
    if (sendStaticFile(req, res, resolveLocalDemoAssetPath(name))) return;
  }

  if (req.method === "POST" && p === "/webhook/kuaidi100") {
    const form = parseKuaidi100FormBody(await readRawBody(req));
    const apiRes = await dispatchCloudAction({ ...baseCtx(), invocationSource: "http_gateway" }, "webhook.kuaidi100", {
      paramRaw: form.paramRaw || url.searchParams.get("param") || "",
      sign: form.sign || url.searchParams.get("sign") || "",
    });
    if (apiRes.ok) { await persistDb(); return sendJson(res, 200, formatKuaidi100Ack(true, "成功", "200")); }
    const status = httpStatusForCode(apiRes.code);
    return sendJson(res, status, formatKuaidi100Ack(false, apiRes.message, String(status)));
  }

  if (req.method === "POST" && p === "/webhook/wxpay") {
    const rawBody = await readRawBody(req);
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(",") : v;
    const apiRes = await dispatchCloudAction({ ...baseCtx(), invocationSource: "http_gateway" }, "webhook.wxpay", { headers, rawBody });
    if (apiRes.ok) { await persistDb(); return sendJson(res, 200, formatWxPayV3Ack(true)); }
    return sendJson(res, httpStatusForCode(apiRes.code), formatWxPayV3Ack(false, apiRes.message));
  }

  if (req.method === "POST" && p === "/wxtz-api") {
    const body = await readJsonBody(req);
    if (body.payload !== undefined && body.payload !== null && !isPlainRecord(body.payload)) {
      return sendJson(res, 400, { ok: false, code: ERROR_CODES.VALIDATION_ERROR, message: "payload 必须是合法 JSON 对象" });
    }
    const actionName = String(body.action ?? "");
    if (isPrivilegedDevAction(actionName) && !ALLOW_LAN_ADMIN && !isLoopback(req.socket?.remoteAddress)) {
      return sendJson(res, 403, {
        ok: false,
        code: ERROR_CODES.FORBIDDEN,
        message: "管理、定时与回调接口仅允许本机回环访问（如需局域网开放请设置 WXTZ_ALLOW_LAN_ADMIN=1）",
      });
    }
    const openid = typeof body.openid === "string" ? body.openid : undefined;
    const isInternal = body.internalKey === INTERNAL_KEY && !openid && (ALLOW_LAN_ADMIN || isLoopback(req.socket?.remoteAddress));
    const apiRes = await dispatchCloudAction(
      {
        ...baseCtx(reqOrigin(req)),
        app: body.app === "mp-buyer" || body.app === "mp-weaver" ? body.app : undefined,
        openid,
        unionid: typeof body.unionid === "string" ? body.unionid : undefined,
        invocationSource: isInternal ? "internal" : openid ? "mp_client" : "http_gateway",
        allowPlaintextPhoneLogin: !ARGS.strictAuth,
        adminToken: nonEmptyStr(body.adminToken) || readBearerToken(req.headers),
        reviewerToken: nonEmptyStr(body.reviewerToken),
        nowUtcMs: typeof body.nowUtcMs === "number" ? body.nowUtcMs : clock(),
      },
      actionName,
      isPlainRecord(body.payload) ? body.payload : {},
    );
    return replyAction(req, res, apiRes);
  }

  if (isGetOrHead && (p === "/admin" || p === "/admin/")) {
    res.writeHead(302, { Location: "/" });
    res.end();
    return;
  }

  if (isGetOrHead) {
    const decoded = decodePathOrThrow(p, "Malformed URL path");
    const match = resolveSafeFile(ADMIN_DIR, decoded === "/" ? "index.html" : decoded.replace(/^\/+/, ""));
    if (match) { sendStaticFile(req, res, match.filePath, match.stat); return; }
  }

  sendJson(res, 404, { ok: false, code: "NOT_FOUND", message: `Unknown route ${req.method} ${p}` });
}

async function main(): Promise<void> {
  const hydrated = !ARGS.reset && (await hydrateDbFromDisk());
  if (!hydrated) await resetToSeed();
  else await persistDb();

  signCurrentAdminToken();
  const lanIp = collectLanIps().primary;

  const server = http.createServer((req, res) => {
    let reqPathname = "/";
    try { reqPathname = new URL(req.url ?? "/", `http://127.0.0.1:${ARGS.port}`).pathname; } catch { }
    const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const originAllowed = isAllowedDevOrigin(originHeader, { lanIp });
    if (originHeader && !originAllowed) {
      if (req.method === "POST" || req.method === "OPTIONS" || isDevControlPath(reqPathname)) {
        return sendJson(res, 403, { ok: false, code: ERROR_CODES.FORBIDDEN, message: "禁止不受信任来源访问本地开发服务" });
      }
    }
    if (originHeader && originAllowed && !isDevControlPath(reqPathname)) {
      res.setHeader("Access-Control-Allow-Origin", originHeader);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    handle(req, res, lanIp).catch((err: unknown) => {
      if (res.headersSent || res.writableEnded) { res.destroy(); return; }
      if (err instanceof HttpRequestError) return sendJson(res, err.status, { ok: false, code: err.code, message: err.message });
      sendJson(res, 500, { ok: false, code: "LOCAL_DEV_ERROR", message: err instanceof Error ? err.message : String(err) });
    });
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    console.error(
      err.code === "EADDRINUSE"
        ? `[wxtz-dev] 端口 ${ARGS.port} 已被占用。查看占用进程：lsof -nP -iTCP:${ARGS.port} -sTCP:LISTEN`
        : `[wxtz-dev] 启动失败：${err.message}`,
    );
    process.exit(1);
  });

  server.listen(ARGS.port, ARGS.host, () => {
    const addr = server.address();
    if (typeof addr === "object" && addr) ARGS.port = addr.port;
    const baseUrl = `http://127.0.0.1:${ARGS.port}`;
    writeFileAtomic(
      INSTANCE_FILE,
      JSON.stringify({ runId: ARGS.runId, pid: process.pid, port: ARGS.port, baseUrl, apiUrl: `${baseUrl}/wxtz-api`, dataDir: ARGS.dataDir, adminToken, gitHead: GIT_HEAD, startedAt: Date.now() }, null, 2),
      { mode: 0o600 },
    );
    console.log(`\n[wxtz-dev] 已启动（run ${ARGS.runId}，数据 ${hydrated ? "已加载" : "已重置为种子"}）`);
    console.log(`  运营总控台   ${baseUrl}/\n  联调控制台   ${baseUrl}/dev\n  HTML 预览    ${baseUrl}/preview`);
    console.log(`  小程序 API   ${baseUrl}/wxtz-api${lanIp ? `   真机 http://${lanIp}:${ARGS.port}/wxtz-api` : ""}`);
    for (const [k, v] of Object.entries(portModes())) console.log(`  ${k.padEnd(11)} ${v}`);
    console.log(`[wxtz-dev] READY ${baseUrl}`);
  });

  let cronTimer: NodeJS.Timeout | undefined;
  let cronRunning = false;
  if (ARGS.autoCron) {
    cronTimer = setInterval(() => {
      if (cronRunning) return;
      cronRunning = true;
      void (async () => {
        try {
          await runCron("cron.dispatchTick");
          await runCron("cron.fiveMinuteWatchdog");
          await persistDb();
        } catch (err) {
          console.error("[wxtz-dev] autoCron tick failed:", err instanceof Error ? err.message : String(err));
        } finally {
          cronRunning = false;
        }
      })();
    }, 60_000);
  }

  const shutdown = () => {
    if (cronTimer) clearInterval(cronTimer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

function isDirectEntry(): boolean {
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
  return entry === fileURLToPath(import.meta.url);
}

if (isDirectEntry()) {
  main().catch((err) => {
    console.error("[wxtz-dev] Fatal:", err);
    process.exit(1);
  });
}

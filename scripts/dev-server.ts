/**
 * The one local server for wuxiantianzhen.
 *
 *   npm run dev                 -> persistent dev server on :3880 (loads .env.local if present)
 *   control-wxtz.mjs launch     -> isolated verify instance (--data-dir /tmp/... --port 0 --strict-auth --mock-ports)
 *
 * Serves the admin console, mini-program API (/wxtz-api), Kuaidi100 form webhook,
 * local uploads, repo-wide HTML preview, a /dev control panel with time fast-forward,
 * and /__doctor for health checks. Seed data lives in ./dev/seed.ts.
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { handleHtmlPreviewRequest } from "./preview-html.mjs";
import {
  ALL_COLLECTION_NAMES,
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  type CollectionName,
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
  normalizePemEnv,
  parseKuaidi100FormBody,
  signAdminJwt,
  type ApiResponse,
  type CloudRequestContext,
  type WebhookSecretsConfig,
} from "@wxtz/cloud";
import { seedDevBaseline } from "./dev/seed.ts";

// ---------- configuration ----------

interface DevArgs {
  port: number;
  host: string;
  dataDir: string;
  runId: string;
  reset: boolean;
  strictAuth: boolean;
  mockPorts: boolean;
  autoCron: boolean;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv: string[]): DevArgs {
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
const UPLOAD_DIR = path.join(ARGS.dataDir, "uploads");
const DB_FILE = path.join(ARGS.dataDir, "db.json");
const INSTANCE_FILE = path.join(ARGS.dataDir, "instance.json");

/** Local-only secrets. Production values come from CloudBase env vars, never from here. */
const JWT_SECRET = process.env.WXTZ_ADMIN_JWT_SECRET ?? `wxtz-local-dev-jwt-secret-${ARGS.runId}-min32chars`;
const BANK_CRYPTO_SECRET = process.env.WXTZ_BANK_CRYPTO_KEY ?? "wxtz-local-dev-bank-aes-key-2026-min32chars";
/** Lets control-wxtz call webhook.* / cron.* as a trusted internal caller. Loopback use only. */
const INTERNAL_KEY = "wxtz-dev-internal";

const KD100_CONFIG = ARGS.mockPorts ? null : loadKuaidi100ConfigFromEnv(process.env);
const KD100_SALT = KD100_CONFIG?.webhookSalt ?? process.env.WXTZ_KD100_SALT?.trim();
const WXPAY_CONFIG = ARGS.mockPorts ? null : loadWxPayV3ConfigFromEnv(process.env);
const WX_OPEN_CONFIG = ARGS.mockPorts ? null : loadWeChatMiniAppConfigFromEnv(process.env);
const WXPAY_PLATFORM_PUB_PEM = normalizePemEnv(process.env.WXTZ_WXPAY_PLATFORM_PUB_PEM);
const WXPAY_API_V3_KEY = process.env.WXTZ_WXPAY_API_V3_KEY?.trim() || undefined;
const WXPAY_MCH_ID = WXPAY_CONFIG?.mchId ?? process.env.WXTZ_WXPAY_MCH_ID?.trim() ?? undefined;

let GIT_HEAD = "unknown";
try {
  GIT_HEAD = execSync("git rev-parse --short HEAD", { cwd: REPO_ROOT, encoding: "utf8" }).trim();
} catch {
  // git unavailable
}

// ---------- state ----------

function createDevPorts() {
  const p = createMockExternalPorts();
  if (KD100_CONFIG) p.logistics = createKuaidi100LogisticsPort(KD100_CONFIG);
  if (WXPAY_CONFIG) p.payment = createWxPayV3PaymentPort(WXPAY_CONFIG);
  if (WX_OPEN_CONFIG) {
    const wx = createWeChatOpenApiPorts(WX_OPEN_CONFIG, { smsFallback: p.notify.sendUrgentSms });
    p.identity = wx.identity;
    p.contentSec = wx.contentSec;
    p.notify = wx.notify;
  }
  return p;
}

let db = new InMemoryDb();
let ports = createDevPorts();
let adminToken = "";
/** Simulated clock offset for time fast-forward (ms). */
let timeOffsetMs = 0;
const clock = (): number => Date.now() + timeOffsetMs;

function portModes(): Record<string, string> {
  const wxApps = WX_OPEN_CONFIG
    ? [WX_OPEN_CONFIG.buyer ? "buyer" : null, WX_OPEN_CONFIG.weaver ? "weaver" : null].filter(Boolean).join("+")
    : "";
  return {
    logistics: KD100_CONFIG ? `kuaidi100 (${KD100_CONFIG.borderUrl})` : "mock",
    payment: WXPAY_CONFIG ? `wxpay v3 (${WXPAY_CONFIG.baseUrl})` : "mock (simulate via /dev)",
    identity: WX_OPEN_CONFIG
      ? `wechat openapi (${wxApps})${ARGS.strictAuth ? "" : " + plaintext phone allowed"}`
      : ARGS.strictAuth
        ? "mock phoneCode only"
        : "mock + plaintext phone allowed",
    notify: WX_OPEN_CONFIG ? `wechat subscribe (${wxApps}) + mock sms` : "mock",
    contentSec: WX_OPEN_CONFIG ? `wechat secCheck (${wxApps})` : "mock",
  };
}

function configuredWebhookSecrets(): WebhookSecretsConfig | undefined {
  if (!KD100_SALT && !WXPAY_PLATFORM_PUB_PEM && !WXPAY_API_V3_KEY) return undefined;
  return {
    kuaidi100Salt: KD100_SALT,
    wxpayPlatformPublicKeyPem: WXPAY_PLATFORM_PUB_PEM || undefined,
    wxpayApiV3Key: WXPAY_API_V3_KEY,
  };
}

function baseCtx(): Omit<CloudRequestContext, "invocationSource"> {
  return {
    db,
    ports,
    adminJwtSecret: JWT_SECRET,
    bankCryptoSecret: BANK_CRYPTO_SECRET,
    webhookSecrets: configuredWebhookSecrets(),
    wxpayMchId: WXPAY_MCH_ID,
    nowUtcMs: clock(),
  };
}

// ---------- persistence ----------

async function persistDbAtomic(): Promise<Record<string, number>> {
  fs.mkdirSync(ARGS.dataDir, { recursive: true });
  const collections: Record<string, unknown[]> = {};
  const counts: Record<string, number> = {};
  for (const col of ALL_COLLECTION_NAMES) {
    const docs = await db.find(col, () => true);
    collections[col] = docs;
    counts[col] = docs.length;
  }
  const tmpFile = `${DB_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmpFile,
    JSON.stringify(
      { updatedAt: new Date().toISOString(), runId: ARGS.runId, gitHead: GIT_HEAD, timeOffsetMs, counts, collections, portLogs: ports.logs },
      null,
      2,
    ),
    "utf8",
  );
  fs.renameSync(tmpFile, DB_FILE);
  return counts;
}

async function hydrateDbFromDisk(): Promise<boolean> {
  if (!fs.existsSync(DB_FILE)) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf8")) as {
      collections?: Record<string, Array<{ _id: string }>>;
      timeOffsetMs?: number;
    };
    if (!raw?.collections || typeof raw.collections !== "object") return false;
    db = new InMemoryDb();
    for (const col of ALL_COLLECTION_NAMES) {
      for (const doc of raw.collections[col] ?? []) {
        if (doc && typeof doc._id === "string") await db.put(col as CollectionName, doc);
      }
    }
    timeOffsetMs = Number(raw.timeOffsetMs ?? 0) || 0;
    return true;
  } catch {
    return false;
  }
}

async function resetToSeed(): Promise<void> {
  db = new InMemoryDb();
  ports = createDevPorts();
  timeOffsetMs = 0;
  await seedDevBaseline(db, { nowUtcMs: clock(), bankCryptoSecret: BANK_CRYPTO_SECRET });
}

// ---------- cron & time ----------

const CRON_ACTIONS = [
  "cron.dispatchTick",
  "cron.fiveMinuteWatchdog",
  "cron.dailySettleAndReconcile",
  "cron.dailyDueAndStockAlert",
  "cron.weeklyGovernance",
] as const;

async function runCron(action: string): Promise<ApiResponse> {
  return dispatchCloudAction({ ...baseCtx(), invocationSource: "timer" }, action, {});
}

/** Advance the simulated clock, then run the crons a real deployment would have fired in between. */
async function advanceTime(ms: number): Promise<Record<string, ApiResponse>> {
  timeOffsetMs += ms;
  const ran: Record<string, ApiResponse> = {};
  ran["cron.dispatchTick"] = await runCron("cron.dispatchTick");
  ran["cron.fiveMinuteWatchdog"] = await runCron("cron.fiveMinuteWatchdog");
  if (ms >= HOUR_MS) ran["cron.dailyDueAndStockAlert"] = await runCron("cron.dailyDueAndStockAlert");
  if (ms >= DAY_MS) ran["cron.dailySettleAndReconcile"] = await runCron("cron.dailySettleAndReconcile");
  if (ms >= 7 * DAY_MS) ran["cron.weeklyGovernance"] = await runCron("cron.weeklyGovernance");
  return ran;
}

// ---------- http helpers ----------

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

function getLanIpv4(): string | null {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const info of entries ?? []) {
      if (info.family === "IPv4" && !info.internal) return info.address;
    }
  }
  return null;
}

function readRawBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  const raw = (await readRawBody(req)).trim();
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function sendFile(res: http.ServerResponse, file: string): void {
  res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}

function httpStatusForCode(code: string): number {
  if (code === ERROR_CODES.FORBIDDEN) return 403;
  if (code === ERROR_CODES.VALIDATION_ERROR) return 400;
  if (code === ERROR_CODES.NOT_FOUND) return 404;
  return 500;
}

/** Old prototype aliases referenced in docs. Everything else under /design/* is served by the preview handler. */
const DESIGN_ALIASES: Record<string, string> = {
  "/design/weaver-funnel": "design/weaver-funnel-prototype.html",
  "/design/weaver-funnel-v2": "design/weaver-funnel-prototype-v2.html",
  "/design/weaver-funnel-v3": "design/weaver-funnel-prototype-v3.html",
};

// ---------- /dev panel ----------

function renderDevPanelHtml(lanIp: string | null): string {
  const lanHint = lanIp ? `http://${lanIp}:${ARGS.port}/wxtz-api` : "未检测到局域网 IP";
  const modes = Object.entries(portModes())
    .map(([k, v]) => `<span><code>${k}</code> ${v}</span>`)
    .join("");
  const cronButtons = CRON_ACTIONS.map((a) => `<button onclick="runCron('${a}')">${a.replace("cron.", "")}</button>`).join("");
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
    code { background: #eef0f4; padding: 2px 6px; border-radius: 4px; font-size: 12px; }
    a { color: #293b63; font-weight: 600; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>本机联调控制台</h1>
      <p class="muted">数据文件 <code>${path.relative(REPO_ROOT, DB_FILE) || DB_FILE}</code> · <a href="/">运营总控台</a> · <a href="/preview">HTML 预览目录</a></p>
      <div class="row"><span>本机 API <code>http://127.0.0.1:${ARGS.port}/wxtz-api</code></span><span>真机 API <code>${lanHint}</code></span></div>
      <h2 style="margin-top:12px">外部接口</h2>
      <div class="modes">${modes}</div>
    </div>
    <div class="card">
      <h2>时间快进 <span id="clock" class="muted"></span></h2>
      <p class="muted">快进后自动补跑期间应触发的定时任务（派单、巡检、每日结款与对账等）。</p>
      <div class="row">
        <button onclick="advance(2*3600e3)">+2 小时</button>
        <button onclick="advance(30*3600e3)">+30 小时</button>
        <button onclick="advance(7*86400e3)">+7 天</button>
        <button onclick="advance(14*86400e3)">+14 天</button>
        <button class="ghost" onclick="resetClock()">回到真实时间</button>
      </div>
    </div>
    <div class="card">
      <h2>定时任务</h2>
      <div class="row">${cronButtons}</div>
    </div>
    <div class="card">
      <h2>模拟外部回调</h2>
      <div class="row" style="margin-bottom:8px">
        <input id="wxOrderId" placeholder="待支付 orderId" style="width:260px" />
        <button onclick="simWxPay()">模拟微信支付成功</button>
      </div>
      <div class="row">
        <input id="kdPkgId" placeholder="packageId" style="width:220px" />
        <select id="kdState">
          <option value="picked_up">picked_up 已取件</option>
          <option value="settled_fee">settled_fee 已结算</option>
          <option value="signed">signed 已签收</option>
          <option value="pickup_failed">pickup_failed 揽货失败</option>
          <option value="lost">lost 丢件</option>
        </select>
        <button onclick="simKd100()">触发快递100回调</button>
      </div>
    </div>
    <div class="card">
      <h2>数据</h2>
      <div class="row" style="margin-bottom:8px">
        <button class="ghost" onclick="refreshState()">刷新摘要</button>
        <button class="danger" onclick="resetDb()">重置为种子数据</button>
      </div>
      <pre id="out">…</pre>
    </div>
  </div>
  <script>
    const out = document.getElementById("out");
    async function postJson(url, body) {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
      const j = await r.json(); out.textContent = JSON.stringify(j, null, 2); showClock(); return j;
    }
    async function showClock() {
      const j = await (await fetch("/__dev/time")).json();
      document.getElementById("clock").textContent = "模拟时间 " + new Date(j.nowUtcMs).toLocaleString("zh-CN") + (j.offsetMs ? "（已快进 " + Math.round(j.offsetMs / 3600e3) + " 小时）" : "");
    }
    const runCron = (action) => postJson("/__dev/cron", { action });
    const advance = (advanceMs) => postJson("/__dev/time", { advanceMs });
    const resetClock = () => postJson("/__dev/time", { reset: true });
    async function simWxPay() {
      const orderId = document.getElementById("wxOrderId").value.trim();
      if (!orderId) { out.textContent = "请先填写 orderId"; return; }
      await postJson("/__dev/simulate-wxpay", { orderId });
    }
    async function simKd100() {
      const packageId = document.getElementById("kdPkgId").value.trim();
      if (!packageId) { out.textContent = "请先填写 packageId"; return; }
      await postJson("/__dev/simulate-kuaidi100", { packageId, state: document.getElementById("kdState").value });
    }
    async function refreshState() { out.textContent = JSON.stringify(await (await fetch("/__dev/state")).json(), null, 2); showClock(); }
    async function resetDb() { if (confirm("确认清空并重建种子数据？")) await postJson("/__dev/reset", {}); }
    refreshState();
  </script>
</body>
</html>`;
}

// ---------- routes ----------

async function handle(req: http.IncomingMessage, res: http.ServerResponse, lanIp: string | null): Promise<void> {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${ARGS.port}`);
  const p = url.pathname;

  if (req.method === "GET" && p === "/dev") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(renderDevPanelHtml(lanIp));
    return;
  }

  if (req.method === "GET" && DESIGN_ALIASES[p]) {
    const file = path.join(REPO_ROOT, DESIGN_ALIASES[p]!);
    if (fs.existsSync(file)) return sendFile(res, file);
  }

  if (handleHtmlPreviewRequest(req, res, { repoRoot: REPO_ROOT, port: ARGS.port, indexPaths: ["/preview", "/preview/"] })) {
    return;
  }

  if (req.method === "GET" && p === "/__doctor") {
    const counts = await persistDbAtomic();
    return sendJson(res, 200, {
      ok: true,
      service: "wxtz-dev-server",
      runId: ARGS.runId,
      pid: process.pid,
      port: ARGS.port,
      dataDir: ARGS.dataDir,
      gitHead: GIT_HEAD,
      strictAuth: ARGS.strictAuth,
      ports: portModes(),
      timeOffsetMs,
      counts,
    });
  }

  if (req.method === "GET" && p === "/__dev/bootstrap") {
    const counts = await persistDbAtomic();
    return sendJson(res, 200, {
      ok: true,
      mode: "local-dev",
      apiUrl: `http://127.0.0.1:${ARGS.port}/wxtz-api`,
      lanApiUrl: lanIp ? `http://${lanIp}:${ARGS.port}/wxtz-api` : null,
      devPanelUrl: `http://127.0.0.1:${ARGS.port}/dev`,
      adminToken,
      ports: portModes(),
      counts,
    });
  }

  if (req.method === "GET" && p === "/__dev/state") {
    const [orders, pkgs, reviews, counts] = await Promise.all([
      db.find<OrderDoc>(COLLECTIONS.ORDERS, () => true),
      db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true),
      db.find<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, () => true),
      persistDbAtomic(),
    ]);
    return sendJson(res, 200, {
      ok: true,
      nowUtcMs: clock(),
      timeOffsetMs,
      counts,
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
        await persistDbAtomic();
        return sendJson(res, 200, { ok: true, nowUtcMs: clock(), offsetMs: 0 });
      }
      const ms = Number(body.advanceMs);
      if (!Number.isFinite(ms) || ms <= 0 || ms > 60 * DAY_MS) {
        return sendJson(res, 400, { ok: false, message: "advanceMs 须为 1 到 60 天之间的毫秒数" });
      }
      const crons = await advanceTime(ms);
      await persistDbAtomic();
      return sendJson(res, 200, { ok: true, nowUtcMs: clock(), offsetMs: timeOffsetMs, crons });
    }
  }

  if (req.method === "POST" && p === "/__dev/simulate-wxpay") {
    const body = await readJsonBody(req);
    const ctx = { ...baseCtx(), invocationSource: "internal" as const, webhookSecrets: undefined };
    const apiRes = await dispatchCloudAction(ctx, "webhook.wxpay", {
      orderId: String(body.orderId ?? "").trim(),
      wxTransactionId: `WX_LOCAL_${Date.now()}`,
    });
    await persistDbAtomic();
    return sendJson(res, 200, apiRes);
  }

  if (req.method === "POST" && p === "/__dev/simulate-kuaidi100") {
    const body = await readJsonBody(req);
    // Internal path without signature; real form-signed callbacks go to /webhook/kuaidi100.
    const ctx = { ...baseCtx(), invocationSource: "internal" as const, webhookSecrets: undefined };
    const apiRes = await dispatchCloudAction(ctx, "webhook.kuaidi100", {
      packageId: String(body.packageId ?? "").trim(),
      state: String(body.state ?? "picked_up"),
      trackingNo: body.trackingNo ? String(body.trackingNo) : `ZT_LOCAL_${Date.now()}`,
      shippingCostFen: body.shippingCostFen !== undefined ? Number(body.shippingCostFen) : 550,
    });
    await persistDbAtomic();
    return sendJson(res, 200, apiRes);
  }

  if (req.method === "POST" && p === "/__dev/cron") {
    const body = await readJsonBody(req);
    const apiRes = await runCron(String(body.action ?? ""));
    await persistDbAtomic();
    return sendJson(res, 200, apiRes);
  }

  if (req.method === "POST" && p === "/__dev/reset") {
    await resetToSeed();
    return sendJson(res, 200, { ok: true, reset: true, counts: await persistDbAtomic() });
  }

  if (req.method === "POST" && p === "/__dev/upload") {
    const body = await readJsonBody(req);
    const ext = path.extname(String(body.fileName || "photo.jpg")).toLowerCase();
    const safeExt = [".jpg", ".jpeg", ".png", ".webp"].includes(ext) ? ext : ".jpg";
    const outName = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${safeExt}`;
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const b64 = String(body.base64 || "").replace(/^data:[^;]+;base64,/, "");
    fs.writeFileSync(path.join(UPLOAD_DIR, outName), b64 ? Buffer.from(b64, "base64") : Buffer.from("wxtz-placeholder"));
    return sendJson(res, 200, { ok: true, fileID: `http://${req.headers.host || `127.0.0.1:${ARGS.port}`}/__dev/uploads/${outName}` });
  }

  if (req.method === "GET" && p.startsWith("/__dev/uploads/")) {
    const target = path.resolve(UPLOAD_DIR, path.basename(p));
    if (target.startsWith(UPLOAD_DIR) && fs.existsSync(target)) return sendFile(res, target);
  }

  if (req.method === "POST" && p === "/webhook/kuaidi100") {
    const form = parseKuaidi100FormBody(await readRawBody(req));
    const apiRes = await dispatchCloudAction({ ...baseCtx(), invocationSource: "http_gateway" }, "webhook.kuaidi100", {
      paramRaw: form.paramRaw || url.searchParams.get("param") || "",
      sign: form.sign || url.searchParams.get("sign") || "",
    });
    if (apiRes.ok) {
      await persistDbAtomic();
      return sendJson(res, 200, formatKuaidi100Ack(true, "成功", "200"));
    }
    const status = httpStatusForCode(apiRes.code);
    return sendJson(res, status, formatKuaidi100Ack(false, apiRes.message, String(status)));
  }

  if (req.method === "POST" && p === "/webhook/wxpay") {
    const rawBody = await readRawBody(req);
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      headers[k] = Array.isArray(v) ? v.join(",") : v;
    }
    const apiRes = await dispatchCloudAction({ ...baseCtx(), invocationSource: "http_gateway" }, "webhook.wxpay", {
      headers,
      rawBody,
    });
    if (apiRes.ok) {
      await persistDbAtomic();
      return sendJson(res, 200, formatWxPayV3Ack(true));
    }
    const status = httpStatusForCode(apiRes.code);
    return sendJson(res, status, formatWxPayV3Ack(false, apiRes.message));
  }

  if (req.method === "POST" && p === "/wxtz-api") {
    const body = await readJsonBody(req);
    const bearer = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7).trim() : undefined;
    const isInternal = body.internalKey === INTERNAL_KEY && !body.openid;
    const apiRes = await dispatchCloudAction(
      {
        ...baseCtx(),
        app: body.app,
        openid: body.openid,
        unionid: body.unionid,
        invocationSource: isInternal ? "internal" : body.openid ? "mp_client" : "http_gateway",
        allowPlaintextPhoneLogin: !ARGS.strictAuth,
        adminToken: body.adminToken ?? bearer,
        nowUtcMs: typeof body.nowUtcMs === "number" ? body.nowUtcMs : clock(),
      },
      String(body.action ?? ""),
      body.payload ?? {},
    );
    await persistDbAtomic();
    return sendJson(res, 200, apiRes);
  }

  if (req.method === "GET") {
    const rel = p === "/" ? "index.html" : p.replace(/^\/+/, "");
    const target = path.resolve(ADMIN_DIR, rel);
    if (target.startsWith(ADMIN_DIR) && fs.existsSync(target) && fs.statSync(target).isFile()) return sendFile(res, target);
  }

  sendJson(res, 404, { ok: false, code: "NOT_FOUND", message: `Unknown route ${req.method} ${p}` });
}

// ---------- main ----------

async function main(): Promise<void> {
  const hydrated = !ARGS.reset && (await hydrateDbFromDisk());
  if (!hydrated) await resetToSeed();
  await persistDbAtomic();

  adminToken = signAdminJwt({ sub: "usr_admin_local", role: "admin", exp: Date.now() + 30 * DAY_MS }, JWT_SECRET);
  const lanIp = getLanIpv4();

  const server = http.createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    handle(req, res, lanIp).catch((err: unknown) => {
      sendJson(res, 500, { ok: false, code: "LOCAL_DEV_ERROR", message: err instanceof Error ? err.message : String(err) });
    });
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(`[wxtz-dev] 端口 ${ARGS.port} 已被占用。查看占用进程：lsof -nP -iTCP:${ARGS.port} -sTCP:LISTEN`);
    } else {
      console.error("[wxtz-dev] 启动失败：", err);
    }
    process.exit(1);
  });

  server.listen(ARGS.port, ARGS.host, () => {
    const addr = server.address();
    if (typeof addr === "object" && addr) ARGS.port = addr.port;
    const baseUrl = `http://127.0.0.1:${ARGS.port}`;
    fs.writeFileSync(
      INSTANCE_FILE,
      JSON.stringify(
        { runId: ARGS.runId, pid: process.pid, port: ARGS.port, baseUrl, apiUrl: `${baseUrl}/wxtz-api`, dataDir: ARGS.dataDir, adminToken, gitHead: GIT_HEAD, startedAt: Date.now() },
        null,
        2,
      ),
    );
    console.log("");
    console.log(`[wxtz-dev] 已启动（run ${ARGS.runId}，数据 ${hydrated ? "已加载" : "已重置为种子"}）`);
    console.log(`  运营总控台   ${baseUrl}/`);
    console.log(`  联调控制台   ${baseUrl}/dev`);
    console.log(`  HTML 预览    ${baseUrl}/preview`);
    console.log(`  小程序 API   ${baseUrl}/wxtz-api${lanIp ? `   真机 http://${lanIp}:${ARGS.port}/wxtz-api` : ""}`);
    for (const [k, v] of Object.entries(portModes())) console.log(`  ${k.padEnd(11)} ${v}`);
    console.log(`[wxtz-dev] READY ${baseUrl}`);
  });

  let cronTimer: NodeJS.Timeout | undefined;
  if (ARGS.autoCron) {
    cronTimer = setInterval(() => {
      void (async () => {
        await runCron("cron.dispatchTick");
        await runCron("cron.fiveMinuteWatchdog");
        await persistDbAtomic();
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

main().catch((err) => {
  console.error("[wxtz-dev] Fatal:", err);
  process.exit(1);
});

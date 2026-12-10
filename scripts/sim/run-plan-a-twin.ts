#!/usr/bin/env node
/**
 * Plan A High-Fidelity Live Simulation Runner (A1–A7).
 *
 * Drives the REAL `packages/workstation/src/server.ts` (:3889) + REAL `ego lite` Chromium
 * (`spaceName = "wxtz-digital-twin-sim"`) + REAL isolated `scripts/dev-server.ts` (:3899)
 * against the Local Doudian Digital Twin (`scripts/sim/doudianDigitalTwin.ts` on :3895).
 *
 * Strict isolation guarantees:
 * - Never touches ports 3880/3881, `.local-dev/`, or `ego lite` space `"wxtz-doudian-workstation"`.
 * - Always tears down child processes, Digital Twin, `wxtz-digital-twin-sim` space, and `/tmp/wxtz-plan-a-*`.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  startDoudianDigitalTwin,
  type DigitalTwinChaosConfig,
  type DigitalTwinHandle,
  type ExportGateChaosConfig,
  type Snapshot2AmbushConfig,
  type TwinAddress,
  type TwinAftersale,
  type TwinAuditEntry,
  type TwinOrder,
  type TwinParcel,
  type TwinProduct,
  type TwinShippingBill,
  type TwinStockUpdateRecord,
  type TwinSubmittedOnlinePost,
} from "./doudianDigitalTwin.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");

const TWIN_HOST = "127.0.0.1";
const TWIN_PORT = Number(process.env.WXTZ_PLAN_A_TWIN_PORT || 3895);
const CLOUD_HOST = "127.0.0.1";
const CLOUD_PORT = Number(process.env.WXTZ_PLAN_A_CLOUD_PORT || 3899);
const WORKSTATION_HOST = "127.0.0.1";
const WORKSTATION_PORT = Number(process.env.WXTZ_PLAN_A_WS_PORT || 3889);
const EGO_SPACE_NAME = "wxtz-digital-twin-sim";
const EGO_SESSION_ID = "wxtz-digital-twin-sim";
const ADMIN_PASSCODE = "wxtz-plan-a-passcode-2026";
const DEFAULT_EGO_BIN = path.join(os.homedir(), ".local", "bin", "ego-browser");

const STRIPPED_LIVE_ENV_KEYS = [
  "WXTZ_DOUDIAN_APP_KEY",
  "WXTZ_DOUDIAN_APP_SECRET",
  "WXTZ_DOUDIAN_ACCESS_TOKEN",
  "WXTZ_ARIA_HEALER_URL",
  "WXTZ_ARIA_HEALER_KEY",
  "WXTZ_CLOUD_ENV",
  "TCB_ENV_ID",
] as const;

function buildIsolatedEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of STRIPPED_LIVE_ENV_KEYS) {
    delete env[key];
  }
  return {
    ...env,
    WXTZ_SIM_ONLY: "1",
    WXTZ_DISABLE_BROWSER_PKILL: "1",
    WXTZ_OVERRIDE_PATH:
      overrides.WXTZ_OVERRIDE_PATH ?? path.join(os.tmpdir(), `wxtz-plan-a-override-${process.pid}.json`),
    WXTZ_WORKSTATION_TOKEN:
      overrides.WXTZ_WORKSTATION_TOKEN ?? `plan_a_ephemeral_${crypto.randomBytes(12).toString("hex")}`,
    ...overrides,
  };
}

interface ScenarioResult {
  id: string;
  name: string;
  ok: boolean;
  ms: number;
  metrics: Record<string, unknown>;
  error?: string;
}

interface ChaosState {
  submittedOnlinePosts: TwinSubmittedOnlinePost[];
  cancelledTrackingNos: string[];
  stockUpdates: TwinStockUpdateRecord[];
  auditLog: TwinAuditEntry[];
  wsClientsCount: number;
  csrfToken: string;
  captchaTriggeredCount: number;
  pageGotoCount: number;
  chaosConfig: DigitalTwinChaosConfig;
}

interface ChaosConfigPatch {
  captchaOnPath?: string | null;
  captchaSolved?: boolean;
  captchaBodyOnly?: boolean;
  authExpired?: boolean;
  authFailureMode?: "code_10008" | "redirect_302" | "html_200" | "http_401";
  csrfRotateOnce?: boolean;
  snapshot2Ambush?: Snapshot2AmbushConfig | null;
  stockBehavior?: "ok" | "async_30001" | "rate_limit_400012";
  exportGate?: ExportGateChaosConfig | null;
  dirtyExportFixtures?: boolean;
  parcelDelayBeforeVisible?: number;
  autoCombine?: boolean;
  addAddressBlock?: boolean;
}

interface WorkstationStatusPayload {
  running: boolean;
  phase: string;
  currentTaskText: string;
  riskPaused?: {
    kind: "captcha" | "auth_expired";
    reason: string;
    pausedAt: number;
    exportPageUrl?: string;
  };
  frontierStatus?: {
    installed: boolean;
    wsReadyState: number | null;
    lastEventAt?: number;
    recentEvents: Array<{
      id: string;
      ts: number;
      kind: string;
      summary: string;
      rawType?: string;
      todoNum?: number;
      taskId?: string;
    }>;
  };
  lastHotFolderScan?: {
    scannedFiles: number;
    skippedDuplicateFiles: number;
    ingestedFiles: Array<{ fileName: string; sha256: string; kind: string; rowCount: number }>;
    deferredUnpairedOrders: Array<{ fileName: string; sha256: string; rowCount: number; reason: string }>;
    errors: string[];
    committedOrders: number;
    committedRefunds: number;
    committedLogistics: number;
    committedBills: number;
  };
  lastOrderPull?: {
    ordersCount: number;
    aftersalesCount: number;
    captureMetrics?: {
      deltaProbeShortCircuited?: boolean;
      durationMs?: number;
    };
  };
  exceptions: Array<{ id: string; kind: string; severity: string; title: string; detail: string; externalOrderId?: string }>;
  recentLogs: Array<{ ts: number; level: string; text: string }>;
}

interface HttpJsonResult<T = Record<string, unknown>> {
  status: number;
  ok: boolean;
  json: T;
  rawText: string;
}

interface CloudProxyController {
  port: number;
  url: string;
  armIntercept: (opts: {
    action: string;
    onHit: (body: Record<string, unknown>) => Promise<void> | void;
  }) => void;
  disarm: () => void;
  close: () => Promise<void>;
}

interface SimWeaverSpec {
  userId: string;
  weaverNo: string;
  realName: string;
  phone: string;
  openid: string;
  province: string;
  city: string;
  district: string;
  detail: string;
  alias: string;
  addressId: string;
  bagCodes: string[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveEgoBin(): string {
  const fromEnv = process.env.WXTZ_EGO_BROWSER_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  if (fs.existsSync(DEFAULT_EGO_BIN)) return DEFAULT_EGO_BIN;
  return "ego-browser";
}

/**
 * Generates a deterministic 19-digit Doudian external order ID that NEVER ends in `0000`
 * (avoiding Excel scientific-notation corruption guards).
 */
function makeOrderId(scenarioNo: number, seq: number): string {
  assert(seq >= 1 && seq <= 999, "seq must be 1..999");
  const suffix = `${scenarioNo}${String(seq).padStart(3, "0")}`;
  const checkDigit = ((scenarioNo * 7 + seq * 3) % 9) + 1;
  const id = `69261001000010${suffix}${checkDigit}`;
  assert(/^\d{19}$/.test(id) && !id.endsWith("0000"), `invalid order id: ${id}`);
  return id;
}

/**
 * Returns yesterday at 11:00:00 CST (03:00:00 UTC) so `computeDoudianPickupSchedule`
 * ALWAYS marks sealed packages immediately eligible (`dispatchEligibleAt <= now`, `preferJdUrgentRelay = false`)
 * regardless of wall-clock hour of day.
 */
function yesterdayDaytimeCstMs(): number {
  const d = new Date(Date.now() - 24 * 3600_000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 3, 0, 0, 0);
}

async function fetchJson<T = Record<string, unknown>>(
  url: string,
  init: RequestInit = {},
  timeoutMs = 90_000,
): Promise<HttpJsonResult<T>> {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const rawText = await res.text();
  let json: unknown = {};
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch {
    json = { rawText };
  }
  return {
    status: res.status,
    ok: res.ok,
    json: json as T,
    rawText,
  };
}

async function waitForHealth(url: string, label: string, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "not started";
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return;
      lastErr = `HTTP ${r.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(150);
  }
  throw new Error(`${label} failed to become healthy at ${url} within ${timeoutMs}ms (${lastErr})`);
}

async function waitForCondition<T>(
  check: () => Promise<T | null | undefined | false>,
  opts: { timeoutMs: number; pollMs?: number; label: string },
): Promise<T> {
  const deadline = Date.now() + opts.timeoutMs;
  const pollMs = opts.pollMs ?? 250;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await sleep(pollMs);
  }
  throw new Error(`Timed out after ${opts.timeoutMs}ms waiting for: ${opts.label}`);
}

async function terminateProcess(proc: ChildProcess | null | undefined, label: string): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(hardTimer);
      resolve();
    };
    proc.once("exit", done);
    proc.once("close", done);
    try {
      proc.kill("SIGTERM");
    } catch {
      done();
      return;
    }
    const killTimer = setTimeout(() => {
      try {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGKILL");
        }
      } catch {}
    }, 3000);
    const hardTimer = setTimeout(() => {
      console.warn(`[teardown] ${label} did not exit within 6s`);
      done();
    }, 6000);
  });
}

function startCloudProxy(targetOrigin: string): Promise<CloudProxyController> {
  let activeIntercept: {
    action: string;
    onHit: (body: Record<string, unknown>) => Promise<void> | void;
    fired: boolean;
  } | null = null;

  const server = http.createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const rawBody = Buffer.concat(chunks);
      let parsedBody: Record<string, unknown> | null = null;
      if (rawBody.length > 0 && req.method === "POST") {
        try {
          const p = JSON.parse(rawBody.toString("utf8")) as unknown;
          if (p && typeof p === "object" && !Array.isArray(p)) {
            parsedBody = p as Record<string, unknown>;
          }
        } catch {}
      }

      if (
        activeIntercept &&
        !activeIntercept.fired &&
        req.method === "POST" &&
        (req.url ?? "").startsWith("/wxtz-api") &&
        parsedBody?.action === activeIntercept.action
      ) {
        activeIntercept.fired = true;
        const hitHandler = activeIntercept.onHit;
        const bodySnap = parsedBody;
        // Fire SIGKILL hook BEFORE forwarding to :3899 so cloud NEVER receives this request!
        await Promise.resolve(hitHandler(bodySnap));
        try {
          req.socket?.destroy();
        } catch {}
        return;
      }

      const fwdHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === "host" || k.toLowerCase() === "content-length") continue;
        if (typeof v === "string") fwdHeaders[k] = v;
        else if (Array.isArray(v)) fwdHeaders[k] = v.join(", ");
      }
      const upstream = await fetch(`${targetOrigin}${req.url ?? "/"}`, {
        method: req.method ?? "GET",
        headers: fwdHeaders,
        ...(req.method !== "GET" && req.method !== "HEAD" ? { body: rawBody } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      const respBuf = Buffer.from(await upstream.arrayBuffer());
      const outHeaders: Record<string, string> = {};
      upstream.headers.forEach((v, k) => {
        if (k.toLowerCase() === "transfer-encoding" || k.toLowerCase() === "content-encoding") return;
        outHeaders[k] = v;
      });
      outHeaders["content-length"] = String(respBuf.length);
      res.writeHead(upstream.status, outHeaders);
      res.end(respBuf);
    } catch (err) {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object") {
        reject(new Error("Cloud proxy failed to bind ephemeral loopback port"));
        return;
      }
      resolve({
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}/wxtz-api`,
        armIntercept: ({ action, onHit }) => {
          activeIntercept = { action, onHit, fired: false };
        },
        disarm: () => {
          activeIntercept = null;
        },
        close: () =>
          new Promise<void>((resClose) => {
            server.close(() => resClose());
          }),
      });
    });
  });
}

async function closeDedicatedEgoSpace(
  childEnv: NodeJS.ProcessEnv = buildIsolatedEnv(process.env),
): Promise<{ closed: boolean; remainingMatches: number; detail: string }> {
  const egoBin = resolveEgoBin();
  const runNodeSnippet = (
    scriptBody: string,
    useSession: boolean,
  ): Promise<{ ok: boolean; remainingMatches?: number; err?: string }> => {
    const outFile = path.join(os.tmpdir(), `wxtz-ego-cleanup-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`);
    const wrapped = `;{\nconst OUT_FILE = ${JSON.stringify(outFile)};\n${scriptBody}\n}\n`;
    const args = useSession ? ["nodejs", "--session", EGO_SESSION_ID, "--timeout-ms", "12000"] : ["nodejs"];
    return new Promise((resolve) => {
      const child = spawn(egoBin, args, { stdio: ["pipe", "pipe", "pipe"], env: childEnv });
      let stderr = "";
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        try { fs.rmSync(outFile, { force: true }); } catch {}
        resolve({ ok: false, err: "cleanup timeout" });
      }, 15_000);
      child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
      child.on("error", (err) => {
        clearTimeout(timer);
        try { fs.rmSync(outFile, { force: true }); } catch {}
        resolve({ ok: false, err: err.message });
      });
      child.on("close", () => {
        clearTimeout(timer);
        let parsed: { ok: boolean; remainingMatches?: number; err?: string } = { ok: false, err: stderr.trim().slice(0, 300) };
        try {
          if (fs.existsSync(outFile)) {
            parsed = JSON.parse(fs.readFileSync(outFile, "utf8")) as { ok: boolean; remainingMatches?: number; err?: string };
          }
        } catch {}
        try { fs.rmSync(outFile, { force: true }); } catch {}
        resolve(parsed);
      });
      child.stdin.end(wrapped, "utf8");
    });
  };

  // Step 1: Close cached handle inside persistent session if present
  await runNodeSnippet(
    `
const fs = await import("node:fs");
const SPACE_NAME = ${JSON.stringify(EGO_SPACE_NAME)};
const cached = globalThis.__wxtzSessions?.[SPACE_NAME];
if (cached?.task) {
  try { await cached.task.finish({ keep: [] }); } catch {}
  delete globalThis.__wxtzSessions[SPACE_NAME];
}
fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");
`,
    true,
  );

  // Step 2: Sweep any remaining `wxtz-digital-twin-sim` space via one-shot `ego-browser nodejs` and verify 0 remain
  const finalCheck = await runNodeSnippet(
    `
const fs = await import("node:fs");
const SPACE_NAME = ${JSON.stringify(EGO_SPACE_NAME)};
const existing = await listTaskSpaces();
for (const s of existing) {
  if (s.name !== SPACE_NAME) continue;
  try {
    const t = s.ownership === "user"
      ? await claimTaskSpace(s.id)
      : s.ownership === "agentDelegatedToUser"
        ? await takeOverTaskSpace(s.id)
        : await taskSpace(s.id);
    await t.finish({ keep: [] });
  } catch {}
}
const after = await listTaskSpaces();
const remainingMatches = after.filter((s) => s.name === SPACE_NAME).length;
fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: remainingMatches === 0, remainingMatches }), "utf8");
`,
    false,
  );

  return {
    closed: Boolean(finalCheck.ok),
    remainingMatches: finalCheck.remainingMatches ?? -1,
    detail: finalCheck.ok
      ? `Closed and verified 0 remaining '${EGO_SPACE_NAME}' task spaces`
      : `Cleanup warning (${finalCheck.err ?? `remaining=${finalCheck.remainingMatches}`})`,
  };
}

// ============================================================================
// Strictly Typed Digital Twin Payload Builders (matching doudianDigitalTwin.ts)
// ============================================================================

function makeTwinProduct(spec: {
  productId: string;
  skuId: string;
  skuCode: string;
  title: string;
  priceFen: number;
  stockNum: number;
}): TwinProduct {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    product_id: spec.productId,
    name: spec.title,
    out_product_id: spec.skuCode,
    market_price: spec.priceFen + 1000,
    discount_price: spec.priceFen,
    stock_num: spec.stockNum,
    presell_type: 0,
    delivery_delay_day: 0,
    first_cid: "20001",
    second_cid: "20010",
    third_cid: "20100",
    leaf_cid: "20100",
    check_status: 3,
    status: 0,
    audit_time: nowSec - 3600,
    req_token: `req_tok_${spec.productId}_${nowSec}`,
    sku_lock_infos: {},
    spec_prices: [
      {
        id: spec.skuId,
        sku_id: spec.skuId,
        code: spec.skuCode,
        stock_num: spec.stockNum,
        step_stock_num: 0,
        lock_stock_num: 0,
        sku_type: 0,
        spec_detail_ids: [1001],
        price: spec.priceFen,
        sku_status: true,
      },
    ],
  };
}

function makeTwinAddress(w: SimWeaverSpec, isDefault = false): TwinAddress {
  return {
    id: w.addressId,
    user_name: w.alias,
    mobile: w.phone,
    province_name: w.province,
    city_name: w.city,
    town_name: w.district,
    street_name: "核心街道",
    detail_address: w.detail,
    detail: w.detail,
    is_default: isDefault ? 1 : 0,
    is_send_default: isDefault ? 1 : 0,
    after_sale_note: "",
    remark: "",
    operation_pre_check_info: { can_delete: !isDefault, allow_delete: !isDefault },
  };
}

function makeTwinOrder(spec: {
  orderId: string;
  skuCode: string;
  productId: string;
  productName: string;
  paidFen?: number;
  qty?: number;
  province?: string;
  city?: string;
  buyerName?: string;
  buyerPhone?: string;
  orderStatus?: number;
  buyerWords?: string;
  createdAgoSec?: number;
}): TwinOrder {
  const nowSec = Math.floor(Date.now() / 1000);
  const createSec = nowSec - (spec.createdAgoSec ?? 1800);
  const paidFen = spec.paidFen ?? 5800;
  const qty = spec.qty ?? 1;
  const prov = spec.province ?? "浙江省";
  const city = spec.city ?? "杭州市";
  const status = spec.orderStatus ?? 2;
  return {
    shop_order_id: spec.orderId,
    order_status: status,
    order_status_info: {
      order_status: status,
      order_status_text: status === 2 ? "备货中" : status === 3 ? "已发货" : "已关闭",
      dead_line_time: nowSec + 48 * 3600,
    },
    create_time: createSec,
    update_time: createSec + 60,
    pay_time: createSec + 10,
    exp_ship_time: nowSec + 48 * 3600,
    pay_amount: paidFen,
    buyer_words: spec.buyerWords ?? "",
    receiver_info: {
      post_receiver: spec.buyerName ?? `买家_${spec.orderId.slice(-4)}`,
      post_tel: spec.buyerPhone ?? `139****${spec.orderId.slice(-4)}`,
      post_addr: {
        province: { name: prov },
        city: { name: city },
        town: { name: "西湖区" },
      },
    },
    product_item: [
      {
        item_order_id: spec.orderId,
        product_id: spec.productId,
        product_name: spec.productName,
        merchant_sku_code: spec.skuCode,
        code: spec.skuCode,
        combo_num: qty,
        pay_amount: paidFen,
        sku_order_status: status,
        aftersale_status: 0,
      },
    ],
  };
}

function makeTwinAftersale(spec: {
  aftersaleId: string;
  orderId: string;
  statusCode: number;
  statusText: string;
  reason?: string;
  applyAgoSec?: number;
}): TwinAftersale {
  const nowSec = Math.floor(Date.now() / 1000);
  const ts = nowSec - (spec.applyAgoSec ?? 900);
  const reason = spec.reason ?? "买家拍错/不想要";
  return {
    after_sale_info: {
      after_sale_id: spec.aftersaleId,
      related_id: spec.orderId,
      shop_order_id: spec.orderId,
      after_sale_status: spec.statusCode,
      after_sale_status_desc: spec.statusText,
      after_sale_status_tag: { text: spec.statusText },
      apply_time: ts,
      update_time: ts + 30,
      reason_text: reason,
    },
    order_info: {
      shop_order_id: spec.orderId,
      sku_order_id: spec.orderId,
      create_time: ts - 1800,
      update_time: ts + 30,
      related_order_info: [{ sku_order_id: spec.orderId, order_id: spec.orderId }],
    },
    text_part: { reason_text: reason },
  };
}

function makeTwinParcel(spec: {
  orderId: string;
  trackingNo: string;
  carrierCode?: string;
  carrierName?: string;
  pickedUp?: boolean;
  signed?: boolean;
  onlineSendTrackStatus?: string;
  buttons?: string[];
  deliveryAgoSec?: number;
}): TwinParcel {
  const nowSec = Math.floor(Date.now() / 1000);
  const deliverySec = nowSec - (spec.deliveryAgoSec ?? 1800);
  const collectSec = spec.pickedUp || spec.signed ? deliverySec + 300 : 0;
  const signSec = spec.signed ? deliverySec + 900 : 0;
  const carrierCode = spec.carrierCode ?? "yunda";
  const carrierName = spec.carrierName ?? "韵达快递";
  const trackStatus =
    spec.onlineSendTrackStatus ??
    (spec.signed ? "signed" : spec.pickedUp ? "collected" : "wait_collect");
  const buttons = spec.buttons ?? (spec.pickedUp || spec.signed ? ["view_detail"] : ["cancel_online_send"]);
  return {
    trackNo: spec.trackingNo,
    express: carrierCode,
    expressName: carrierName,
    deliveryTime: deliverySec,
    collectTime: collectSec,
    signTime: signSec,
    updateTime: signSec || collectSec || deliverySec,
    packageState: spec.signed ? 3 : spec.pickedUp ? 2 : 1,
    packageStateDesc: spec.signed ? "已签收" : spec.pickedUp ? "已揽收" : "待揽收",
    online_send_track_status: trackStatus,
    deliver_goods_status: "deliver_goods_finish",
    buttons,
    orderList: [
      {
        shop_order_id: spec.orderId,
        orderId: spec.orderId,
        skuOrderInfoList: [{ sku_order_id: spec.orderId }],
      },
    ],
    exceptionList: [],
  };
}

function makeTwinBill(spec: {
  billId: string;
  trackingNo: string;
  amountFen: number;
  settleAgoSec?: number;
}): TwinShippingBill {
  const nowSec = Math.floor(Date.now() / 1000);
  const ts = nowSec - (spec.settleAgoSec ?? 1200);
  return {
    id: spec.billId,
    chargeNo: spec.trackingNo,
    logisticsNo: spec.trackingNo,
    settlementAmount: spec.amountFen,
    settlementAmountYuan: (spec.amountFen / 100).toFixed(2),
    amountUnit: "fen",
    feeCategoryId: "BASE_FREIGHT",
    feeName: "在线寄件基础运费",
    settlementTime: ts,
    settleTime: ts,
  };
}

// ============================================================================
// Main Runner
// ============================================================================

async function main(): Promise<void> {
  const suiteStartedAt = performance.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-plan-a-"));
  const cloudDataDir = path.join(tmpDir, "cloud-data");
  const wsStatePath = path.join(tmpDir, "workstation-state.json");
  const wsQueuePath = path.join(tmpDir, "workstation-queue.json");
  const wsWalPath = path.join(tmpDir, "dispatch-wal.json");
  const wsOverridePath = path.join(tmpDir, "locators.override.json");
  const hotFolderDir = path.join(tmpDir, "hot-folder");
  fs.mkdirSync(cloudDataDir, { recursive: true });
  fs.mkdirSync(hotFolderDir, { recursive: true });

  const wsToken = `plan_a_tok_${crypto.randomBytes(12).toString("hex")}`;
  const wsOrigin = `http://${WORKSTATION_HOST}:${WORKSTATION_PORT}`;
  const cloudDirectOrigin = `http://${CLOUD_HOST}:${CLOUD_PORT}`;

  let twin: DigitalTwinHandle | null = null;
  let cloudProc: ChildProcess | null = null;
  let wsProc: ChildProcess | null = null;
  let cloudProxy: CloudProxyController | null = null;
  const results: ScenarioResult[] = [];

  let cleanupPromise: Promise<void> | null = null;
  const runCleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      console.log(`[teardown] Stopping workstation :${WORKSTATION_PORT} and cloud :${CLOUD_PORT}...`);
      await terminateProcess(wsProc, `workstation :${WORKSTATION_PORT}`);
      wsProc = null;
      await terminateProcess(cloudProc, `cloud dev-server :${CLOUD_PORT}`);
      cloudProc = null;
      if (cloudProxy) {
        const proxy = cloudProxy;
        cloudProxy = null;
        await proxy.close().catch(() => {});
      }
      if (twin) {
        const activeTwin = twin;
        twin = null;
        console.log(`[teardown] Closing Local Doudian Digital Twin :${TWIN_PORT}...`);
        await activeTwin.close().catch(() => {});
      }
      console.log(`[teardown] Closing dedicated ego-browser space '${EGO_SPACE_NAME}'...`);
      const egoCleanup = await closeDedicatedEgoSpace(
        buildIsolatedEnv(process.env, {
          WXTZ_OVERRIDE_PATH: wsOverridePath,
          WXTZ_WORKSTATION_TOKEN: wsToken,
        }),
      );
      console.log(`[teardown] ${egoCleanup.detail}`);
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    })();
    return cleanupPromise;
  };

  const onSigInt = () => {
    console.warn("[signal] Received SIGINT, tearing down isolated Plan A stack...");
    void runCleanup().finally(() => process.exit(130));
  };
  const onSigTerm = () => {
    console.warn("[signal] Received SIGTERM, tearing down isolated Plan A stack...");
    void runCleanup().finally(() => process.exit(143));
  };
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  const cloudLogs: string[] = [];
  const wsLogs: string[] = [];
  const pushRingLog = (ring: string[], line: string) => {
    ring.push(line);
    if (ring.length > 120) ring.shift();
  };

  let adminToken = "";
  let currentCloudProxyUrl = "";

  // Helper: Cloud API call directly against :3899
  async function cloudInvoke<T = Record<string, unknown>>(
    action: string,
    payload: Record<string, unknown> = {},
    opts: { app?: "mp-weaver" | "mp-buyer"; openid?: string; nowUtcMs?: number } = {},
  ): Promise<T> {
    const body: Record<string, unknown> = {
      action,
      payload,
      ...(opts.app ? { app: opts.app } : {}),
      ...(opts.openid ? { openid: opts.openid } : { adminToken }),
      ...(opts.nowUtcMs !== undefined ? { nowUtcMs: opts.nowUtcMs } : {}),
    };
    const r = await fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>(
      `${cloudDirectOrigin}/wxtz-api`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(!opts.openid && adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        },
        body: JSON.stringify(body),
      },
      30_000,
    );
    if (!r.ok || !r.json.ok) {
      throw new Error(`cloud ${action} failed (HTTP ${r.status} ${r.json.code ?? ""}): ${r.json.message ?? r.rawText}`);
    }
    return r.json.data as T;
  }

  async function cloudDevCron(action: string): Promise<void> {
    const r = await fetchJson<{ ok: boolean; message?: string }>(`${cloudDirectOrigin}/__dev/cron`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    if (!r.ok || !r.json.ok) {
      throw new Error(`dev cron ${action} failed: ${r.json.message ?? r.rawText}`);
    }
  }

  // Helper: Workstation API call against :3889
  async function wsApi<T = Record<string, unknown>>(
    method: "GET" | "POST",
    routePath: string,
    body?: Record<string, unknown>,
    timeoutMs = 120_000,
  ): Promise<HttpJsonResult<{ ok: boolean; data?: T; code?: string; message?: string }>> {
    return fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>(
      `${wsOrigin}${routePath}`,
      {
        method,
        headers: {
          "X-Workstation-Token": wsToken,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      timeoutMs,
    );
  }

  async function wsStatus(): Promise<WorkstationStatusPayload> {
    const r = await wsApi<WorkstationStatusPayload>("GET", "/api/workstation/status");
    assert(r.ok && r.json.ok && r.json.data, `GET /api/workstation/status failed: ${r.rawText}`);
    return r.json.data;
  }

  // Helper: Digital Twin Chaos API against :3895
  async function chaosReset(): Promise<void> {
    assert(twin, "twin not started");
    const r = await fetchJson(`${twin.origin}/__chaos/reset`, { method: "POST" });
    assert(r.ok, `POST /__chaos/reset failed: ${r.rawText}`);
  }

  async function chaosSeed(payload: {
    mode?: "replace" | "merge";
    orders?: TwinOrder[];
    aftersales?: TwinAftersale[];
    parcels?: TwinParcel[];
    products?: TwinProduct[];
    addresses?: TwinAddress[];
    shippingBills?: TwinShippingBill[];
  }): Promise<void> {
    assert(twin, "twin not started");
    const r = await fetchJson(`${twin.origin}/__chaos/seed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert(r.ok, `POST /__chaos/seed failed: ${r.rawText}`);
  }

  async function chaosConfig(patch: ChaosConfigPatch): Promise<void> {
    assert(twin, "twin not started");
    const r = await fetchJson(`${twin.origin}/__chaos/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    assert(r.ok, `POST /__chaos/config failed: ${r.rawText}`);
  }

  async function chaosCaptchaSolve(): Promise<void> {
    assert(twin, "twin not started");
    const r = await fetchJson(`${twin.origin}/__chaos/captcha/solve`, { method: "POST" });
    assert(r.ok, `POST /__chaos/captcha/solve failed: ${r.rawText}`);
  }

  async function chaosWsPush(body: Record<string, unknown>): Promise<void> {
    assert(twin, "twin not started");
    const r = await fetchJson(`${twin.origin}/__chaos/ws/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert(r.ok, `POST /__chaos/ws/push failed: ${r.rawText}`);
  }

  async function chaosState(): Promise<ChaosState> {
    assert(twin, "twin not started");
    const r = await fetchJson<ChaosState>(`${twin.origin}/__chaos/state`);
    assert(r.ok, `GET /__chaos/state failed: ${r.rawText}`);
    return r.json;
  }

  async function spawnWorkstationProcess(): Promise<ChildProcess> {
    assert(twin, "twin not started");
    const child = spawn(process.execPath, [path.join(REPO_ROOT, "packages/workstation/src/server.ts")], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildIsolatedEnv(process.env, {
        WXTZ_WORKSTATION_PORT: String(WORKSTATION_PORT),
        WXTZ_WORKSTATION_HOST: WORKSTATION_HOST,
        WXTZ_STATE_PATH: wsStatePath,
        WXTZ_QUEUE_PATH: wsQueuePath,
        WXTZ_DISPATCH_WAL_PATH: wsWalPath,
        WXTZ_OVERRIDE_PATH: wsOverridePath,
        WXTZ_HOT_FOLDER_DIR: hotFolderDir,
        WXTZ_EGO_SPACE_NAME: EGO_SPACE_NAME,
        WXTZ_DOUDIAN_ORIGIN: twin.origin,
        WXTZ_CLOUD_API_URL: currentCloudProxyUrl,
        WXTZ_WORKSTATION_TOKEN: wsToken,
        WXTZ_ADMIN_TOKEN: adminToken,
      }),
    });
    child.stdout?.on("data", (buf: Buffer) => pushRingLog(wsLogs, buf.toString("utf8").trim()));
    child.stderr?.on("data", (buf: Buffer) => pushRingLog(wsLogs, `[stderr] ${buf.toString("utf8").trim()}`));
    await waitForHealth(`${wsOrigin}/health`, `workstation :${WORKSTATION_PORT}`, 25_000);
    const cfgRes = await wsApi("POST", "/api/workstation/config", {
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
      cloudEndpointUrl: currentCloudProxyUrl,
      cloudAdminToken: adminToken,
      csvHotFolderDir: hotFolderDir,
    });
    assert(cfgRes.ok && cfgRes.json.ok, `configure workstation failed: ${cfgRes.rawText}`);
    return child;
  }

  // Shared catalog & weaver fixtures
  const SIM_STYLES = [
    { skuCode: "TZ-SASA-01", name: "天真宝宝·sasa 挂件", productId: "3700000001", skuId: "990001", priceFen: 5800 },
    { skuCode: "TZ-PAPA-01", name: "天真宝宝·papa 桌面摆件", productId: "3700000002", skuId: "990002", priceFen: 6800 },
    { skuCode: "TZ-MOMO-01", name: "天真宝宝·momo 钥匙扣", productId: "3700000003", skuId: "990003", priceFen: 4900 },
  ] as const;

  const SIM_WEAVERS: SimWeaverSpec[] = [
    {
      userId: "usr_sim_w1",
      weaverNo: "ZJ26101",
      realName: "陈清织",
      phone: "13811001001",
      openid: "oid_sim_w1",
      province: "浙江省",
      city: "嘉兴市",
      district: "南湖区",
      detail: "凌公塘路 101 号",
      alias: "D1-ZJ26101-陈清织",
      addressId: "addr_twin_101",
      bagCodes: [],
    },
    {
      userId: "usr_sim_w2",
      weaverNo: "ZJ26102",
      realName: "林婉织",
      phone: "13811001002",
      openid: "oid_sim_w2",
      province: "浙江省",
      city: "杭州市",
      district: "拱墅区",
      detail: "湖墅南路 102 号",
      alias: "D1-ZJ26102-林婉织",
      addressId: "addr_twin_102",
      bagCodes: [],
    },
    {
      userId: "usr_sim_w3",
      weaverNo: "ZJ26103",
      realName: "周晴织",
      phone: "13811001003",
      openid: "oid_sim_w3",
      province: "江苏省",
      city: "苏州市",
      district: "吴中区",
      detail: "东吴北路 103 号",
      alias: "D1-ZJ26103-周晴织",
      addressId: "addr_twin_103",
      bagCodes: [],
    },
    {
      userId: "usr_sim_w4",
      weaverNo: "ZJ26104",
      realName: "许宁织",
      phone: "13811001004",
      openid: "oid_sim_w4",
      province: "江苏省",
      city: "无锡市",
      district: "滨湖区",
      detail: "太湖大道 104 号",
      alias: "D1-ZJ26104-许宁织",
      addressId: "addr_twin_104",
      bagCodes: [],
    },
    {
      userId: "usr_sim_w5",
      weaverNo: "ZJ26105",
      realName: "何柔织",
      phone: "13811001005",
      openid: "oid_sim_w5",
      province: "浙江省",
      city: "宁波市",
      district: "鄞州区",
      detail: "天童南路 105 号",
      alias: "D1-ZJ26105-何柔织",
      addressId: "addr_twin_105",
      bagCodes: [],
    },
  ];

  // Helper: Deterministically create a `ready_to_ship` Doudian package assigned to `targetWeaver`
  // purely via real `/wxtz-api` calls, eligible for immediate dispatch regardless of time-of-day.
  async function createReadyToShipPackageForWeaver(params: {
    targetWeaver: SimWeaverSpec;
    externalOrderId: string;
    skuCode?: string;
    paidFen?: number;
  }): Promise<{ packageId: string; bagCode: string }> {
    const skuCode = params.skuCode ?? "TZ-SASA-01";
    const paidFen = params.paidFen ?? 5800;

    // 1. Temporarily set ONLY targetWeaver acceptingOrders=true so dispatchTick assigns deterministically
    const allLiveIds = ["usr_w_live_01", "usr_w_mp_02", ...SIM_WEAVERS.map((w) => w.userId)];
    await Promise.all(
      allLiveIds.map((uid) =>
        cloudInvoke("admin.manageWeaverStatus", {
          userId: uid,
          acceptingOrders: uid === params.targetWeaver.userId,
        }),
      ),
    );

    // 2. Commit Doudian order directly into cloud with dispatchableAtMs in the past (no cooling delay)
    await cloudInvoke("admin.commitDouyinCsv", {
      orderRows: [
        {
          externalOrderId: params.externalOrderId,
          skuCode,
          qty: 1,
          paidFen,
          province: "浙江省",
          city: "杭州市",
          maskedName: `买家_${params.externalOrderId.slice(-4)}`,
          maskedPhone: `139****${params.externalOrderId.slice(-4)}`,
        },
      ],
      refundRows: [],
      confirmZeroRefundsToday: true,
      doudianShopId: "D1",
      dispatchableAtMs: Date.now() - 120_000,
      autoDispatchNow: false,
    });

    // 3. Run real dispatch tick -> assigns to targetWeaver (`offered`)
    await cloudDevCron("cron.dispatchTick");

    // 4. Locate packageId via fulfillment card lookup
    const card = await cloudInvoke<{
      found: boolean;
      packageId?: string;
      packageStatus?: string;
      weaverNo?: string;
    }>("admin.lookupOrderFulfillmentCard", {
      externalOrderId: params.externalOrderId,
    });
    assert(card.found && card.packageId, `Failed to locate package for ${params.externalOrderId}`);
    assert.equal(
      card.packageStatus,
      "offered",
      `Expected package ${card.packageId} (${params.externalOrderId}) to be offered after dispatchTick, got packageStatus=${card.packageStatus}, weaverNo=${card.weaverNo}`,
    );
    assert.equal(
      card.weaverNo,
      params.targetWeaver.weaverNo,
      `Expected package ${card.packageId} assigned to ${params.targetWeaver.weaverNo}, got ${card.weaverNo}`,
    );
    const packageId = card.packageId;

    // 5. Weaver accepts -> submits 2-angle QC photos -> admin approves -> weaver seals with yesterday 11:00 CST anchor
    await cloudInvoke(
      "weaver.respondOffer",
      { packageId, decision: "accept" },
      { app: "mp-weaver", openid: params.targetWeaver.openid },
    );

    const submitRes = await cloudInvoke<{ reviewId?: string; nextStatus?: string }>(
      "weaver.submitFinishedWork",
      {
        packageId,
        photoSlots: {
          frontOnScaleCard: "cloud://local/front-ok.png",
          sidePlumpness: "cloud://local/side-ok.png",
        },
        imageHashes: [`hash_f_${params.externalOrderId}`, `hash_s_${params.externalOrderId}`],
      },
      { app: "mp-weaver", openid: params.targetWeaver.openid },
    );

    if (submitRes.nextStatus === "photo_review" && submitRes.reviewId) {
      await cloudInvoke("admin.arbitratePhotoReview", {
        reviewId: submitRes.reviewId,
        approve: true,
      });
    }

    const bagCode = params.targetWeaver.bagCodes.shift();
    assert(bagCode, `No unused bag sticker remaining for ${params.targetWeaver.weaverNo}`);
    const sealRes = await cloudInvoke<{ status: string }>(
      "weaver.sealAndSubmit",
      {
        packageId,
        bagStickerCode: bagCode,
        sealedPhotoFileId: "cloud://local/front-ok.png",
      },
      {
        app: "mp-weaver",
        openid: params.targetWeaver.openid,
        nowUtcMs: yesterdayDaytimeCstMs(),
      },
    );
    assert.equal(sealRes.status, "ready_to_ship", `Expected ready_to_ship after sealAndSubmit, got ${sealRes.status}`);

    // Restore acceptingOrders=true for all sim weavers
    await Promise.all(
      SIM_WEAVERS.map((w) =>
        cloudInvoke("admin.manageWeaverStatus", { userId: w.userId, acceptingOrders: true }),
      ),
    );
    return { packageId, bagCode };
  }

  async function runScenario(id: string, name: string, fn: () => Promise<Record<string, unknown>>): Promise<void> {
    const t0 = performance.now();
    try {
      const metrics = await fn();
      results.push({ id, name, ok: true, ms: Math.round(performance.now() - t0), metrics });
      console.log(`[PASS] ${id} ${name} (${Math.round(performance.now() - t0)}ms)`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({ id, name, ok: false, ms: Math.round(performance.now() - t0), metrics: {}, error: message });
      console.error(`[FAIL] ${id} ${name} (${Math.round(performance.now() - t0)}ms): ${message}`);
    }
  }

  try {
    // ========================================================================
    // Bootstrap Isolated Stack: Twin + Cloud + Proxy + Workstation
    // ========================================================================
    console.log(`[bootstrap] Starting Local Doudian Digital Twin on ${TWIN_HOST}:${TWIN_PORT} (strictCsrfValidation=true)...`);
    twin = await startDoudianDigitalTwin({
      port: TWIN_PORT,
      host: TWIN_HOST,
      strictCsrfValidation: true,
    });

    console.log(`[bootstrap] Starting isolated cloud dev-server on ${CLOUD_HOST}:${CLOUD_PORT}...`);
    cloudProc = spawn(
      process.execPath,
      [
        path.join(REPO_ROOT, "scripts/dev-server.ts"),
        "--port", String(CLOUD_PORT),
        "--host", CLOUD_HOST,
        "--data-dir", cloudDataDir,
        "--run-id", "plan-a-sim",
        "--reset",
        "--mock-ports",
      ],
      {
        cwd: REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildIsolatedEnv(process.env, {
          WXTZ_ADMIN_PASSCODE: ADMIN_PASSCODE,
          WXTZ_ADMIN_JWT_SECRET: "wxtz-plan-a-jwt-secret-2026-min32chars",
          WXTZ_BANK_CRYPTO_KEY: "wxtz-plan-a-bank-key-2026-min32chars",
          WXTZ_INTERNAL_KEY: "wxtz-plan-a-internal-key-2026",
          WXTZ_OVERRIDE_PATH: wsOverridePath,
          WXTZ_WORKSTATION_TOKEN: wsToken,
        }),
      },
    );
    cloudProc.stdout?.on("data", (buf: Buffer) => pushRingLog(cloudLogs, buf.toString("utf8").trim()));
    cloudProc.stderr?.on("data", (buf: Buffer) => pushRingLog(cloudLogs, `[stderr] ${buf.toString("utf8").trim()}`));
    await waitForHealth(`${cloudDirectOrigin}/health`, `cloud dev-server :${CLOUD_PORT}`, 25_000);

    // Admin login via passcode on :3899
    const loginRes = await fetchJson<{ ok: boolean; data?: { token?: string }; message?: string }>(
      `${cloudDirectOrigin}/wxtz-api`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "admin.login",
          payload: { passcode: ADMIN_PASSCODE, operatorId: "usr_admin_plan_a", persistDevice: false },
        }),
      },
    );
    assert(loginRes.ok && loginRes.json.ok && loginRes.json.data?.token, `admin.login failed: ${loginRes.rawText}`);
    adminToken = loginRes.json.data.token;

    // Configure 24h dispatch window & 0-min cooling so scenarios work deterministically at any CST hour
    await cloudInvoke("admin.updateSettings", {
      dispatch: { dispatchStart: "00:00", dispatchEnd: "23:59" },
      doudian: { driver: "ego_cdp", presaleCoolMin: 0, spotCoolMin: 0 },
    });

    // Clear seed demo ready_to_ship order (`DY_SEED_READY_01`) so it never interferes with A2/A3 waves
    await cloudInvoke("admin.commitDouyinCsv", {
      orderRows: [],
      refundRows: [{ externalOrderId: "DY_SEED_READY_01", refundStatus: "refunded", stage: "confirmed", reason: "Plan A baseline cleanup" }],
      confirmZeroRefundsToday: false,
      doudianShopId: "D1",
    });

    // Seed 3rd style `TZ-MOMO-01` + bind all 3 styles to Doudian product IDs with `autoSyncDoudianStock: true`
    await cloudInvoke("admin.upsertPattern", {
      _id: "pat_momo_01",
      skuCode: "TZ-MOMO-01",
      version: 1,
      status: "approved",
      parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "奶白 环起 6X", stitchCount: 6 }] }],
    });
    await cloudInvoke("admin.upsertStyle", {
      _id: "TZ-MOMO-01",
      name: "天真宝宝·momo 钥匙扣",
      standardMin: 75,
      patternId: "pat_momo_01",
      yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 15 }],
      yarnPoolAccrualFen: 350,
      craftFeeFen: 2400,
      weaverShipShareFen: 300,
      status: "active",
    });
    await cloudInvoke("admin.upsertProduct", {
      _id: "prod_momo_mto",
      skuCode: "TZ-MOMO-01",
      saleType: "made_to_order",
      title: "天真宝宝·momo 钥匙扣",
      priceFen: 4900,
      isOnSale: true,
    });
    for (const st of SIM_STYLES) {
      await cloudInvoke("admin.bindStyleDoudianProduct", {
        skuCode: st.skuCode,
        doudianProductId: st.productId,
        autoSyncDoudianStock: true,
      });
    }

    // Seed 5 live weavers on :3899 + bind openids + generate bag stickers
    for (const w of SIM_WEAVERS) {
      await cloudInvoke("admin.upsertWeaverProfile", {
        userId: w.userId,
        phone: w.phone,
        realName: w.realName,
        nickname: w.realName,
        weaverNo: w.weaverNo,
        regionCode: "jzh",
        pool: "live",
        shippingMode: "auto_pickup",
        doudianShopId: "D1",
        doudianAddrSyncState: "synced",
        acceptingOrders: true,
        dailyCapacityMin: 480,
        creditScore: 120,
        sendAddress: {
          province: w.province,
          city: w.city,
          district: w.district,
          detail: w.detail,
          contactName: w.realName,
          contactPhone: w.phone,
        },
      });
      await cloudInvoke("auth.login", { phone: w.phone, nickname: w.realName }, { app: "mp-weaver", openid: w.openid });
      const stickers = await cloudInvoke<{ codes: string[] }>("admin.generateBagStickers", {
        weaverId: w.userId,
        qty: 8,
      });
      w.bagCodes.push(...(stickers.codes ?? []));
    }

    // Start transparent local cloud proxy (used cleanly by A3 for deterministic mid-dispatch SIGKILL)
    cloudProxy = await startCloudProxy(cloudDirectOrigin);
    currentCloudProxyUrl = cloudProxy.url;

    // Spawn real workstation server on configured port
    console.log(`[bootstrap] Starting real workstation server on ${WORKSTATION_HOST}:${WORKSTATION_PORT}...`);
    wsProc = await spawnWorkstationProcess();

    const baseProducts = SIM_STYLES.map((st) =>
      makeTwinProduct({
        productId: st.productId,
        skuId: st.skuId,
        skuCode: st.skuCode,
        title: st.name,
        priceFen: st.priceFen,
        stockNum: 30,
      }),
    );
    const baseAddresses = SIM_WEAVERS.map((w, idx) => makeTwinAddress(w, idx === 0));

    // ========================================================================
    // A1: Multiplexed Sweep + Delta Short-Circuit + Real Frontier WS Push & Reconnect Swap
    // ========================================================================
    await runScenario("A1", "Multiplexed Sweep + Delta Short-Circuit + Frontier WS & Reconnect Swap", async () => {
      await chaosReset();
      const a1Orders = Array.from({ length: 15 }, (_, i) => {
        const st = SIM_STYLES[i % SIM_STYLES.length]!;
        return makeTwinOrder({
          orderId: makeOrderId(1, i + 1),
          skuCode: st.skuCode,
          productId: st.productId,
          productName: st.name,
          paidFen: st.priceFen,
          createdAgoSec: 600 + i * 60,
        });
      });
      const a1Aftersales = [
        makeTwinAftersale({
          aftersaleId: "AS_A1_01",
          orderId: makeOrderId(1, 14),
          statusCode: 6,
          statusText: "待商家处理",
        }),
        makeTwinAftersale({
          aftersaleId: "AS_A1_02",
          orderId: makeOrderId(1, 15),
          statusCode: 11,
          statusText: "待商家收货",
        }),
      ];
      const a1Parcels = [
        makeTwinParcel({ orderId: makeOrderId(1, 901), trackingNo: "YD770010001001", pickedUp: false }),
        makeTwinParcel({ orderId: makeOrderId(1, 902), trackingNo: "YD770010001002", pickedUp: true }),
      ];
      const a1Bills = [
        makeTwinBill({ billId: "BILL_A1_01", trackingNo: "YD770010001001", amountFen: 380 }),
        makeTwinBill({ billId: "BILL_A1_02", trackingNo: "YD770010001002", amountFen: 420 }),
      ];

      await chaosSeed({
        products: baseProducts,
        addresses: baseAddresses.slice(0, 3),
        orders: a1Orders,
        aftersales: a1Aftersales,
        parcels: a1Parcels,
        shippingBills: a1Bills,
      });

      // 1. Multiplexed 6-domain sweep
      const sweepRes = await wsApi<{
        products: unknown[];
        ordersCount: number;
        aftersalesCount: number;
        parcelsCount: number;
        billsCount: number;
        addressBook: { normalAddressCount: number; addresses: unknown[] };
        authRedirectedPages: string[];
        captchaPages: string[];
      }>("POST", "/api/workstation/sync-readonly");
      assert(sweepRes.ok && sweepRes.json.ok && sweepRes.json.data, `sync-readonly failed: ${sweepRes.rawText}`);
      const sweep = sweepRes.json.data;
      assert(sweep.products.length >= 3, `expected products >= 3, got ${sweep.products.length}`);
      assert(sweep.ordersCount >= 15, `expected orders >= 15, got ${sweep.ordersCount}`);
      assert(sweep.aftersalesCount >= 2, `expected aftersales >= 2, got ${sweep.aftersalesCount}`);
      assert(sweep.parcelsCount >= 2, `expected parcels >= 2, got ${sweep.parcelsCount}`);
      assert(sweep.billsCount >= 2, `expected bills >= 2, got ${sweep.billsCount}`);
      assert(sweep.addressBook.addresses.length >= 3, `expected addresses >= 3, got ${sweep.addressBook.addresses.length}`);
      assert.equal(sweep.authRedirectedPages.length, 0, "unexpected authRedirectedPages");
      assert.equal(sweep.captchaPages.length, 0, "unexpected captchaPages");

      // 2. First sync-orders commits all 15 orders & 2 aftersales
      const sync1 = await wsApi<{
        orders: {
          ordersCount: number;
          aftersalesCount: number;
          committedSummary?: { createdPackages: number };
        };
      }>("POST", "/api/workstation/sync-orders", { pullOnly: true });
      assert(sync1.ok && sync1.json.ok && sync1.json.data, `1st sync-orders failed: ${sync1.rawText}`);
      assert(sync1.json.data.orders.ordersCount >= 15, `expected 1st sync ordersCount >= 15, got ${sync1.json.data.orders.ordersCount}`);
      assert((sync1.json.data.orders.committedSummary?.createdPackages ?? 0) >= 1, "expected 1st sync to commit packages");

      // Transition Twin to idle zero-delta state (0 stock_up orders, 0 wait_audit aftersales)
      // Anchor delta probe once, then call sync-orders again -> must short-circuit in < 1500ms!
      await chaosSeed({
        products: baseProducts,
        addresses: baseAddresses,
        orders: [],
        aftersales: [],
        parcels: a1Parcels,
        shippingBills: a1Bills,
      });
      const anchorProbe = await wsApi<{ ok: boolean; stockUpOrders?: number }>("POST", "/api/workstation/delta-probe");
      assert(anchorProbe.ok && anchorProbe.json.ok && anchorProbe.json.data?.ok, `delta-probe anchor failed: ${anchorProbe.rawText}`);

      const tDelta = performance.now();
      const sync2 = await wsApi<{
        orders: {
          ordersCount: number;
          captureMetrics?: { deltaProbeShortCircuited?: boolean; durationMs?: number };
        };
      }>("POST", "/api/workstation/sync-orders", { pullOnly: true });
      const deltaElapsedMs = Math.round(performance.now() - tDelta);
      assert(sync2.ok && sync2.json.ok && sync2.json.data, `2nd sync-orders failed: ${sync2.rawText}`);
      assert.equal(
        sync2.json.data.orders.captureMetrics?.deltaProbeShortCircuited,
        true,
        `expected deltaProbeShortCircuited=true, got ${JSON.stringify(sync2.json.data.orders.captureMetrics)}`,
      );
      assert(deltaElapsedMs < 1500, `expected delta short-circuit < 1500ms, took ${deltaElapsedMs}ms`);

      // 3. Real Frontier WebSocket push + auto-wakeup + reconnect_swap
      const enCfg = await wsApi("POST", "/api/workstation/config", {
        autopilotEnabled: true,
        enableFrontierPush: true,
        enableAutoStockCruise: false,
      });
      assert(enCfg.ok && enCfg.json.ok, `enable autopilot Frontier failed: ${enCfg.rawText}`);

      try {
        // Wait for Frontier hook to install on real browser WebSocket (15s frontierTimer)
        const installedStatus = await waitForCondition(
          async () => {
            const st = await wsApi<{ installed: boolean; wsReadyState: number | null; recentEvents: unknown[] }>(
              "GET",
              "/api/workstation/frontier/status",
            );
            const cState = await chaosState();
            if (st.ok && st.json.data?.installed && st.json.data.wsReadyState === 1 && cState.wsClientsCount >= 1) {
              return { frontier: st.json.data, wsClientsCount: cState.wsClientsCount };
            }
            return null;
          },
          { timeoutMs: 25_000, pollMs: 400, label: "Frontier listener installed on real WebSocket" },
        );

        const pushOrderId = makeOrderId(1, 501);
        const beforeLogsCount = (await wsStatus()).recentLogs.filter((l) => l.text.includes("Frontier")).length;
        await chaosWsPush({
          payload: {
            web_floating_notices: [
              {
                notice_id: `notice_ref_${pushOrderId}`,
                title: "买家退款申请提醒",
                content: `订单 ${pushOrderId} 买家申请售后退款`,
                template_code: "aftersale_apply",
                jump_url: "/ffa/maftersale/aftersale/list",
              },
            ],
          },
        });

        // Wait for workstation to drain real Frontier WS event and trigger auto-wakeup
        const refundDrained = await waitForCondition(
          async () => {
            const snap = await wsStatus();
            const ev = (snap.frontierStatus?.recentEvents ?? []).find(
              (e) => e.kind === "aftersale_alert" || e.summary.includes(pushOrderId) || /退款|售后/.test(e.summary),
            );
            const woke =
              snap.recentLogs.some((l) => /收到抖店 Frontier 实时推送/.test(l.text)) ||
              snap.recentLogs.filter((l) => l.text.includes("Frontier")).length > beforeLogsCount;
            if (ev && woke) return { ev, woke };
            return null;
          },
          { timeoutMs: 25_000, pollMs: 400, label: "Frontier refund_notice drained & auto-wakeup triggered" },
        );

        // Trigger reconnect_swap so browser swaps window.frontierInstance.fws to a brand-new WebSocket
        await chaosWsPush({ cmd: "reconnect_swap" });
        // Wait >11s (past the 10s ensureAttached watcher) so hook detects swapped fws reference
        await sleep(11_500);

        const postSwapDesc = "加急售后待处理提醒";
        await chaosWsPush({
          payload: {
            "230001": [
              {
                id: "todo_post_swap_01",
                content_struct: JSON.stringify({
                  todo_reminder: {
                    todo_desc: postSwapDesc,
                    todo_num: 7,
                    jump_url: "/ffa/maftersale/aftersale/list",
                  },
                }),
              },
            ],
          },
        });

        const postSwapDrained = await waitForCondition(
          async () => {
            const st = await wsApi<{
              installed: boolean;
              wsReadyState: number | null;
              recentEvents: Array<{ id: string; kind: string; summary: string; todoNum?: number }>;
            }>("GET", "/api/workstation/frontier/status");
            const hit = (st.json.data?.recentEvents ?? []).find(
              (e) => e.summary.includes(postSwapDesc) || e.todoNum === 7,
            );
            return hit ? { hit, wsReadyState: st.json.data?.wsReadyState } : null;
          },
          { timeoutMs: 25_000, pollMs: 400, label: "Post-reconnect_swap todo_reminder received" },
        );

        return {
          sweepProducts: sweep.products.length,
          sweepOrders: sweep.ordersCount,
          sweepAftersales: sweep.aftersalesCount,
          sweepParcels: sweep.parcelsCount,
          sweepBills: sweep.billsCount,
          deltaShortCircuitMs: deltaElapsedMs,
          wsClientsCount: installedStatus.wsClientsCount,
          refundEventKind: refundDrained.ev.kind,
          postSwapSummary: postSwapDrained.hit.summary,
        };
      } finally {
        await wsApi("POST", "/api/workstation/config", { autopilotEnabled: false });
        // Drain A1 test orders out of confirming/waiting_dispatch so A2/A3/A5 dispatchTick queues stay clean
        await cloudInvoke("admin.commitDouyinCsv", {
          orderRows: [],
          refundRows: a1Orders.map((o) => ({
            externalOrderId: o.shop_order_id,
            refundStatus: "refunded",
            stage: "confirmed",
            reason: "A1 fixture cleanup",
          })),
          confirmZeroRefundsToday: false,
          doudianShopId: "D1",
        });
      }
    });

    // ========================================================================
    // A2: Real `full_auto` Direct RPC Dispatch + 500ms Snapshot 2 Ambush + `assist_fill` DOM Dry-Run
    // ========================================================================
    await runScenario("A2", "Direct RPC Dispatch + 500ms Snapshot 2 Ambush + assist_fill DOM Dry-Run", async () => {
      await chaosReset();
      const oidControl = makeOrderId(2, 1);
      const oidAmbushRefund = makeOrderId(2, 2);
      const oidAmbushFreight = makeOrderId(2, 3);
      const oidAmbushXinjiang = makeOrderId(2, 4);
      const oidDryRun = makeOrderId(2, 5);

      const [w1, w2, w3, w4, w5] = SIM_WEAVERS;
      assert(w1 && w2 && w3 && w4 && w5);

      await createReadyToShipPackageForWeaver({ targetWeaver: w1, externalOrderId: oidControl });
      await createReadyToShipPackageForWeaver({ targetWeaver: w2, externalOrderId: oidAmbushRefund });
      await createReadyToShipPackageForWeaver({ targetWeaver: w3, externalOrderId: oidAmbushFreight });
      await createReadyToShipPackageForWeaver({ targetWeaver: w4, externalOrderId: oidAmbushXinjiang });

      await chaosSeed({
        products: baseProducts,
        addresses: baseAddresses,
        orders: [
          makeTwinOrder({ orderId: oidControl, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件" }),
          makeTwinOrder({ orderId: oidAmbushRefund, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件" }),
          makeTwinOrder({ orderId: oidAmbushFreight, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件" }),
          makeTwinOrder({ orderId: oidAmbushXinjiang, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件" }),
          makeTwinOrder({ orderId: oidDryRun, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件" }),
        ],
        aftersales: [],
        parcels: [],
        shippingBills: [],
      });

      await wsApi("POST", "/api/workstation/config", {
        onlinePostDirectRpc: true,
        autopilotMode: "full_auto",
        maxFreightFen: 600,
      });

      type DispatchWaveApiData = {
        dispatchedWeavers: number;
        capturedWaybills: number;
        blockedExceptions: number;
        details?: Array<{ weaverId: string; weaverNo: string; outcome: string; trackingNos?: string[]; reason?: string }>;
      };

      // 1. Clean control weaver (W1) -> MUST succeed with real waybill + cloud upload
      await chaosConfig({ snapshot2Ambush: null });
      const ctrlRes = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
        mode: "full_auto",
        singleWeaverId: w1.userId,
      });
      assert(ctrlRes.ok && ctrlRes.json.ok && ctrlRes.json.data, `A2 control dispatch failed: ${ctrlRes.rawText}`);
      assert.equal(ctrlRes.json.data.dispatchedWeavers, 1, `control weaver must dispatch: ${JSON.stringify(ctrlRes.json.data)}`);
      assert.equal(ctrlRes.json.data.capturedWaybills, 1, "control weaver must capture 1 waybill");
      const controlTrackingNo = (ctrlRes.json.data.details ?? []).find((d) => d.weaverId === w1.userId)?.trackingNos?.[0];
      assert(controlTrackingNo, "control weaver missing trackingNo");

      // Verify control waybill was uploaded to :3899 cloud
      const cloudCard = await cloudInvoke<{ found: boolean; trackingNo?: string }>("admin.lookupOrderFulfillmentCard", {
        externalOrderId: oidControl,
      });
      assert.equal(cloudCard.trackingNo, controlTrackingNo, `cloud :3899 missing control trackingNo (${JSON.stringify(cloudCard)})`);

      // 2. Ambush 1 (W2): buyer applies refund during 500ms window between Snapshot 1 & Snapshot 2
      await chaosConfig({ snapshot2Ambush: { orderId: oidAmbushRefund, kind: "refund" } });
      const amb1Res = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
        mode: "full_auto",
        singleWeaverId: w2.userId,
      });
      assert(amb1Res.ok && amb1Res.json.ok && amb1Res.json.data, `A2 ambush-refund call failed: ${amb1Res.rawText}`);
      assert.equal(amb1Res.json.data.dispatchedWeavers, 0, "ambush refund MUST NOT submit");
      assert.equal(amb1Res.json.data.blockedExceptions, 1, `ambush refund MUST block: ${JSON.stringify(amb1Res.json.data)}`);

      // 3. Ambush 2 (W3): freight jumps to 850 fen (> maxFreightFen 600) strictly on Snapshot 2 (`onSecondCallOnly: true`)
      const auditLenBeforeFreightAmbush = (await chaosState()).auditLog.length;
      await chaosConfig({
        snapshot2Ambush: {
          orderId: oidAmbushFreight,
          kind: "freight_jump",
          freightFen: 850,
          onSecondCallOnly: true,
        },
      });
      const amb2Res = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
        mode: "full_auto",
        singleWeaverId: w3.userId,
      });
      assert(amb2Res.ok && amb2Res.json.ok && amb2Res.json.data, `A2 ambush-freight call failed: ${amb2Res.rawText}`);
      assert.equal(amb2Res.json.data.dispatchedWeavers, 0, "ambush freight_jump MUST NOT submit");
      assert.equal(amb2Res.json.data.blockedExceptions, 1, `ambush freight_jump MUST block: ${JSON.stringify(amb2Res.json.data)}`);
      const freightExpressHits = (await chaosState()).auditLog
        .slice(auditLenBeforeFreightAmbush)
        .filter((e) => e.pathname === "/api/order/get_online_send_express_info");
      assert(
        freightExpressHits.length >= 2 &&
          !freightExpressHits[0]?.note?.includes("freight_jump") &&
          freightExpressHits.slice(1).some((e) => e.note?.includes("freight_jump=850")),
        `Expected freight_jump to pass Snapshot 1 cleanly and ambush Snapshot 2 (Call #2+), got hits: ${JSON.stringify(freightExpressHits)}`,
      );

      // 4. Ambush 3 (W4): structured address change to 新疆乌鲁木齐 during 500ms Snapshot 2 window (NO synthetic buyerWords!)
      const auditLenBeforeAddrAmbush = (await chaosState()).auditLog.length;
      await chaosConfig({
        snapshot2Ambush: {
          orderId: oidAmbushXinjiang,
          kind: "address_changed",
        },
      });
      const amb3Res = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
        mode: "full_auto",
        singleWeaverId: w4.userId,
      });
      assert(amb3Res.ok && amb3Res.json.ok && amb3Res.json.data, `A2 ambush-xinjiang call failed: ${amb3Res.rawText}`);
      assert.equal(amb3Res.json.data.dispatchedWeavers, 0, "ambush address_xinjiang MUST NOT submit");
      assert.equal(amb3Res.json.data.blockedExceptions, 1, `ambush address_xinjiang MUST block: ${JSON.stringify(amb3Res.json.data)}`);
      const addrSearchHits = (await chaosState()).auditLog
        .slice(auditLenBeforeAddrAmbush)
        .filter((e) => e.pathname === "/api/order/searchlist" && e.query.includes(oidAmbushXinjiang));
      assert(
        addrSearchHits.length >= 2,
        `Expected address_changed ambush to exercise both Snapshot 1 and Snapshot 2 searchlist calls, got ${addrSearchHits.length} hits`,
      );

      const cStateAfterAuto = await chaosState();
      assert.equal(
        cStateAfterAuto.submittedOnlinePosts.length,
        1,
        `expected exactly 1 submittedOnlinePosts in Digital Twin (0 false ambush submissions), got ${cStateAfterAuto.submittedOnlinePosts.length}`,
      );

      // Clear ambush & cancel blocked ambush orders in cloud so visual DOM dry-run targets only clean oidDryRun
      await chaosConfig({ snapshot2Ambush: null });
      await cloudInvoke("admin.commitDouyinCsv", {
        orderRows: [],
        refundRows: [oidAmbushRefund, oidAmbushFreight, oidAmbushXinjiang].map((externalOrderId) => ({
          externalOrderId,
          refundStatus: "refunded",
          stage: "confirmed",
          reason: "A2 ambush cleanup before visual dry-run",
        })),
        confirmZeroRefundsToday: false,
        doudianShopId: "D1",
      });

      // 5. Visual DOM `assist_fill` + `dryRunReset: true` with `onlinePostDirectRpc: false`
      await createReadyToShipPackageForWeaver({ targetWeaver: w5, externalOrderId: oidDryRun });
      await wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: false });

      const assistRes = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
        mode: "assist_fill",
        singleWeaverId: w5.userId,
      });
      assert(assistRes.ok && assistRes.json.ok && assistRes.json.data, `A2 assist_fill failed: ${assistRes.rawText}`);
      assert.equal(assistRes.json.data.dispatchedWeavers, 0, "assist_fill MUST NOT submit");
      const assistDetail = (assistRes.json.data.details ?? []).find((d) => d.weaverId === w5.userId);
      assert.equal(assistDetail?.outcome, "assist_filled", `expected assist_filled, got ${JSON.stringify(assistDetail)}`);

      // Run full self-check L4 dry-run (`mode: "assist_fill", dryRunReset: true`) on the real online-post DOM
      const selfCheckRes = await wsApi<{
        status: string;
        dryRunReadback?: {
          orderId: string;
          allGatesGreen: boolean;
          submitted: boolean;
          resetDone: boolean;
          selectedCarrierText: string;
          estimatedFreightFen: number | null;
        };
      }>("POST", "/api/workstation/self-check", { mode: "full", force: true });
      assert(selfCheckRes.ok && selfCheckRes.json.ok && selfCheckRes.json.data, `A2 self-check full failed: ${selfCheckRes.rawText}`);
      const drill = selfCheckRes.json.data.dryRunReadback;
      assert(drill, `expected dryRunReadback from full self-check: ${JSON.stringify(selfCheckRes.json.data)}`);
      assert.equal(drill.allGatesGreen, true, `expected dryRun allGatesGreen=true, got ${JSON.stringify(drill)}`);
      assert.equal(drill.submitted, false, "dryRun MUST have submitted=false");
      assert.equal(drill.resetDone, true, "dryRun MUST have resetDone=true");

      const cStateAfterDryRun = await chaosState();
      assert.equal(
        cStateAfterDryRun.submittedOnlinePosts.length,
        1,
        `expected 0 extra submittedOnlinePosts after assist_fill + dryRunReset, got ${cStateAfterDryRun.submittedOnlinePosts.length}`,
      );

      // Cleanup oidDryRun and restore direct RPC
      await wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: true });
      await cloudInvoke("admin.commitDouyinCsv", {
        orderRows: [],
        refundRows: [{ externalOrderId: oidDryRun, refundStatus: "refunded", stage: "confirmed", reason: "A2 dry-run cleanup" }],
        confirmZeroRefundsToday: false,
        doudianShopId: "D1",
      });

      return {
        controlTrackingNo,
        blockedAmbushCount: 3,
        submittedOnlinePosts: cStateAfterDryRun.submittedOnlinePosts.length,
        dryRunCarrier: drill.selectedCarrierText,
        dryRunFreightFen: drill.estimatedFreightFen,
        dryRunResetDone: drill.resetDone,
      };
    });

    // ========================================================================
    // A3: Real `SIGKILL` (`kill -9`) Mid-Dispatch Crash & WAL Recovery
    // ========================================================================
    await runScenario("A3", "Real SIGKILL (kill -9) Mid-Dispatch Crash & WAL Recovery", async () => {
      await chaosReset();
      const oidCrash = makeOrderId(3, 1);
      const w1 = SIM_WEAVERS[0]!;

      await createReadyToShipPackageForWeaver({ targetWeaver: w1, externalOrderId: oidCrash });
      await chaosSeed({
        products: baseProducts,
        addresses: baseAddresses,
        orders: [
          makeTwinOrder({
            orderId: oidCrash,
            skuCode: "TZ-SASA-01",
            productId: "3700000001",
            productName: "天真宝宝·sasa 挂件",
          }),
        ],
        aftersales: [],
        parcels: [],
        shippingBills: [],
      });

      await wsApi("POST", "/api/workstation/config", {
        onlinePostDirectRpc: true,
        autopilotMode: "full_auto",
      });

      const beforePostsCount = (await chaosState()).submittedOnlinePosts.length;
      let sigkillSent = false;
      let sigkillCompletedPromise: Promise<void> | null = null;

      assert(cloudProxy, "cloudProxy missing");
      cloudProxy.armIntercept({
        action: "admin.importDouyinLogistics",
        onHit: () => {
          sigkillSent = true;
          const victim = wsProc;
          if (victim && victim.exitCode === null) {
            sigkillCompletedPromise = new Promise<void>((resolve) => {
              victim.once("exit", () => resolve());
              victim.kill("SIGKILL");
            });
          }
        },
      });

      // Trigger full_auto dispatch -> Twin books waybill, WAL written, then SIGKILL before :3899 upload!
      let dispatchErrored = false;
      try {
        await wsApi("POST", "/api/workstation/dispatch", {
          mode: "full_auto",
          singleWeaverId: w1.userId,
        });
      } catch {
        dispatchErrored = true;
      }
      cloudProxy.disarm();

      assert(sigkillSent, "Expected cloud proxy to intercept admin.importDouyinLogistics and send SIGKILL");
      assert(dispatchErrored, "Expected HTTP dispatch call to drop on SIGKILL");
      if (sigkillCompletedPromise) await sigkillCompletedPromise;
      assert(wsProc?.signalCode === "SIGKILL" || wsProc?.exitCode !== null, "Workstation process must have terminated on SIGKILL");

      // Verify Digital Twin booked 1 waybill
      const postCrashTwin = await chaosState();
      assert.equal(
        postCrashTwin.submittedOnlinePosts.length,
        beforePostsCount + 1,
        `expected Twin to have booked exactly 1 waybill before SIGKILL, got ${postCrashTwin.submittedOnlinePosts.length}`,
      );
      const bookedTrackingNo = postCrashTwin.submittedOnlinePosts[beforePostsCount]?.trackingNos?.[0];
      assert(bookedTrackingNo, "Twin missing booked trackingNo before SIGKILL");

      // Verify WAL file on disk exists with unfinished checkpoint (`submitting` or `pending_waybill_upload`)
      assert(fs.existsSync(wsWalPath), `WAL file missing on disk at ${wsWalPath}`);
      const walEntries = JSON.parse(fs.readFileSync(wsWalPath, "utf8")) as Array<{
        weaverId: string;
        status: string;
        targetOrderIds: string[];
      }>;
      const pendingWal = walEntries.find(
        (e) => e.weaverId === w1.userId && (e.status === "submitting" || e.status === "pending_waybill_upload"),
      );
      assert(pendingWal, `Expected unfinished WAL checkpoint for ${w1.userId}, got ${JSON.stringify(walEntries)}`);

      // Verify cloud :3899 does NOT yet have the waybill
      const preRecoveryCard = await cloudInvoke<{ found: boolean; trackingNo?: string }>(
        "admin.lookupOrderFulfillmentCard",
        { externalOrderId: oidCrash },
      );
      assert(!preRecoveryCard.trackingNo, `Cloud :3899 should NOT have waybill prior to recovery, got ${preRecoveryCard.trackingNo}`);

      // Respawn :3889 workstation pointing to exact same statePath & dispatchCheckpointPath
      wsProc = await spawnWorkstationProcess();

      // Trigger next dispatch -> WAL crash recovery queries parcelCenter, recovers waybill into :3899, NEVER double-books!
      const recoveryRes = await wsApi("POST", "/api/workstation/dispatch", {
        mode: "full_auto",
        singleWeaverId: w1.userId,
      });
      assert(recoveryRes.ok && recoveryRes.json.ok, `WAL recovery dispatch failed: ${recoveryRes.rawText}`);

      const postRecoveryTwin = await chaosState();
      assert.equal(
        postRecoveryTwin.submittedOnlinePosts.length,
        beforePostsCount + 1,
        `CRITICAL: WAL recovery MUST NOT double-book! submittedOnlinePosts changed from ${beforePostsCount + 1} to ${postRecoveryTwin.submittedOnlinePosts.length}`,
      );

      // Verify cloud :3899 NOW has the exact recovered waybill
      const postRecoveryCard = await cloudInvoke<{ found: boolean; trackingNo?: string }>(
        "admin.lookupOrderFulfillmentCard",
        { externalOrderId: oidCrash },
      );
      assert.equal(
        postRecoveryCard.trackingNo,
        bookedTrackingNo,
        `Cloud :3899 recovered trackingNo mismatch: expected ${bookedTrackingNo}, got ${JSON.stringify(postRecoveryCard)}`,
      );

      // Verify WAL unfinished checkpoint was cleared
      const walAfter = JSON.parse(fs.readFileSync(wsWalPath, "utf8")) as Array<{ status: string }>;
      const stillPending = walAfter.filter((e) => e.status === "submitting" || e.status === "pending_waybill_upload");
      assert.equal(stillPending.length, 0, `Expected 0 unfinished WAL checkpoints after recovery, got ${JSON.stringify(stillPending)}`);

      return {
        walStatusAtCrash: pendingWal.status,
        recoveredTrackingNo: postRecoveryCard.trackingNo,
        submittedOnlinePostsAfterRecovery: postRecoveryTwin.submittedOnlinePosts.length,
      };
    });

    // ========================================================================
    // A4: Real `TTGCaptcha` Hanging `window.fetch` + Sentinel + `riskPaused` + Resume
    // ========================================================================
    await runScenario("A4", "Real TTGCaptcha Hanging fetch + Sentinel + riskPaused + Resume", async () => {
      await chaosReset();
      await chaosSeed({
        products: baseProducts,
        addresses: baseAddresses,
        orders: [
          makeTwinOrder({
            orderId: makeOrderId(4, 1),
            skuCode: "TZ-SASA-01",
            productId: "3700000001",
            productName: "天真宝宝·sasa 挂件",
          }),
        ],
        aftersales: [],
        parcels: [],
        shippingBills: [],
      });

      // Ensure browser tab is already on Twin origin before recording pageGotoCount
      const preProbe = await wsApi("POST", "/api/workstation/delta-probe");
      assert(preProbe.ok && preProbe.json.ok, `A4 pre-probe failed: ${preProbe.rawText}`);

      const beforeState = await chaosState();
      const pageGotoBefore = beforeState.pageGotoCount;

      await chaosConfig({ captchaOnPath: "/api/order/searchlist", captchaSolved: false });

      const tCap = performance.now();
      const capRes = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
      const capElapsedMs = Math.round(performance.now() - tCap);

      assert(!capRes.ok || !capRes.json.ok, "Expected sync-orders to fail on TTGCaptcha");
      assert(
        /CAPTCHA_REQUIRED|安全验证|滑块/i.test(capRes.json.message ?? capRes.rawText),
        `Expected CAPTCHA_REQUIRED error, got: ${capRes.rawText}`,
      );
      assert(capElapsedMs < 10_000, `Expected rapid sentinel detection (< 10s, NOT 25s timeout), took ${capElapsedMs}ms`);

      const statusPaused = await wsStatus();
      assert.equal(statusPaused.riskPaused?.kind, "captcha", `Expected riskPaused.kind=captcha, got ${JSON.stringify(statusPaused.riskPaused)}`);

      const afterFirstState = await chaosState();
      assert.equal(
        afterFirstState.pageGotoCount,
        pageGotoBefore,
        `page.goto MUST NOT fire on CAPTCHA (before=${pageGotoBefore}, after=${afterFirstState.pageGotoCount})`,
      );
      assert(afterFirstState.captchaTriggeredCount >= 1, "Expected Digital Twin captchaTriggeredCount >= 1");

      // Second sync-orders while riskPaused & captcha unsolved MUST reject immediately without hitting /api/order/searchlist
      const searchListHitsBefore2nd = afterFirstState.auditLog.filter((e) =>
        e.pathname.includes("/api/order/searchlist"),
      ).length;
      const capRes2 = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
      assert(!capRes2.ok || !capRes2.json.ok, "Expected 2nd sync-orders while captcha active to reject");
      assert(
        /CAPTCHA_REQUIRED|安全验证|滑块/i.test(capRes2.json.message ?? capRes2.rawText),
        `Expected 2nd call CAPTCHA_REQUIRED, got: ${capRes2.rawText}`,
      );
      const afterSecondState = await chaosState();
      const searchListHitsAfter2nd = afterSecondState.auditLog.filter((e) =>
        e.pathname.includes("/api/order/searchlist"),
      ).length;
      assert.equal(
        searchListHitsAfter2nd,
        searchListHitsBefore2nd,
        `2nd sync-orders should NOT hit Twin /api/order/searchlist (before=${searchListHitsBefore2nd}, after=${searchListHitsAfter2nd})`,
      );
      assert.equal(afterSecondState.pageGotoCount, pageGotoBefore, "pageGotoCount must still not increment");

      // Solve captcha + disarm + resume workstation
      await chaosConfig({ captchaOnPath: null, captchaSolved: true });
      await chaosCaptchaSolve();
      await sleep(350);
      const resumeRes = await wsApi("POST", "/api/workstation/risk-pause/resume");
      assert(resumeRes.ok && resumeRes.json.ok, `risk-pause/resume failed: ${resumeRes.rawText}`);

      const statusResumed = await wsStatus();
      assert(!statusResumed.riskPaused, `Expected riskPaused cleared after resume, got ${JSON.stringify(statusResumed.riskPaused)}`);

      const recoveredSync = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
      assert(recoveredSync.ok && recoveredSync.json.ok, `Post-resume sync-orders failed: ${recoveredSync.rawText}`);

      return {
        sentinelDetectMs: capElapsedMs,
        pageGotoBefore,
        pageGotoAfter: afterSecondState.pageGotoCount,
        captchaTriggeredCount: afterFirstState.captchaTriggeredCount,
        searchListHitsBlockedOn2ndCall: searchListHitsAfter2nd - searchListHitsBefore2nd,
      };
    });

    // ========================================================================
    // A5: Direct Cancel Pickup + Direct Stock Async `30001` & `400012` Halt
    // ========================================================================
    await runScenario("A5", "Direct Cancel Pickup + Direct Stock Async 30001 & 400012 Halt", async () => {
      await chaosReset();
      const oidUnpicked = makeOrderId(5, 1);
      const oidPickedUp = makeOrderId(5, 2);
      const trackUnpicked = "YD770050001001";
      const trackPickedUp = "YD770050001002";

      const [w1, w2] = SIM_WEAVERS;
      assert(w1 && w2);

      // Seed 2 ready_to_ship packages in cloud, both booked as `pickup_scheduled` (no pickedUpAtMs yet in cloud)
      const pkg1 = await createReadyToShipPackageForWeaver({ targetWeaver: w1, externalOrderId: oidUnpicked });
      const pkg2 = await createReadyToShipPackageForWeaver({ targetWeaver: w2, externalOrderId: oidPickedUp });
      await cloudInvoke("admin.importDouyinLogistics", {
        rows: [
          { externalOrderId: oidUnpicked, trackingNo: trackUnpicked, carrierCode: "yunda" },
          { externalOrderId: oidPickedUp, trackingNo: trackPickedUp, carrierCode: "yunda" },
        ],
      });

      // Seed Twin: Pkg 1 un-picked-up (cancellable), Pkg 2 already picked-up (`collected`), BOTH with confirmed buyer refunds
      await chaosSeed({
        products: baseProducts,
        addresses: baseAddresses,
        orders: [],
        aftersales: [
          makeTwinAftersale({
            aftersaleId: "AS_A5_01",
            orderId: oidUnpicked,
            statusCode: 12,
            statusText: "退款成功",
          }),
          makeTwinAftersale({
            aftersaleId: "AS_A5_02",
            orderId: oidPickedUp,
            statusCode: 12,
            statusText: "退款成功",
          }),
        ],
        parcels: [
          makeTwinParcel({
            orderId: oidUnpicked,
            trackingNo: trackUnpicked,
            pickedUp: false,
            onlineSendTrackStatus: "wait_collect",
            buttons: ["cancel_online_send"],
          }),
          makeTwinParcel({
            orderId: oidPickedUp,
            trackingNo: trackPickedUp,
            pickedUp: true,
            onlineSendTrackStatus: "collected",
            buttons: ["view_detail"],
          }),
        ],
        shippingBills: [],
      });

      // Part 1: Trigger sync-orders -> pulls confirmed refunds & automatically executes cancelScheduledPickup on both!
      const syncCancelRes = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
      assert(syncCancelRes.ok && syncCancelRes.json.ok, `A5 cancel-pickup sync-orders failed: ${syncCancelRes.rawText}`);

      const twinAfterCancel = await chaosState();
      assert(
        twinAfterCancel.cancelledTrackingNos.includes(trackUnpicked),
        `Expected un-picked-up ${trackUnpicked} in cancelledTrackingNos, got ${JSON.stringify(twinAfterCancel.cancelledTrackingNos)}`,
      );
      assert(
        !twinAfterCancel.cancelledTrackingNos.includes(trackPickedUp),
        `Already picked-up ${trackPickedUp} MUST NOT appear in cancelledTrackingNos`,
      );

      // Verify cloud state transitions for both packages
      const cardUnpicked = await cloudInvoke<{ packageStatus?: string; aftersaleState?: string }>(
        "admin.lookupOrderFulfillmentCard",
        { externalOrderId: oidUnpicked },
      );
      const cardPickedUp = await cloudInvoke<{ packageStatus?: string; aftersaleState?: string }>(
        "admin.lookupOrderFulfillmentCard",
        { externalOrderId: oidPickedUp },
      );
      assert.equal(
        cardUnpicked.packageStatus,
        "cancelled_made",
        `Expected un-picked-up pkg ${pkg1.packageId} -> cancelled_made, got ${JSON.stringify(cardUnpicked)}`,
      );
      assert(
        cardPickedUp.packageStatus === "shipped" || cardPickedUp.aftersaleState === "in_transit_intercept",
        `Expected picked-up pkg ${pkg2.packageId} escalated to in_transit_intercept/shipped, got ${JSON.stringify(cardPickedUp)}`,
      );

      // Part 2a: Direct Stock Async 30001 on SKU 1 (TZ-SASA-01), SKU 2 & 3 aligned
      const plan = await cloudInvoke<Record<string, { totalSafeQty: number }>>("admin.liveSafeStockPlan", {
        doudianShopId: "D1",
      });
      const targetSasa = plan["TZ-SASA-01"]?.totalSafeQty ?? 10;
      const targetPapa = plan["TZ-PAPA-01"]?.totalSafeQty ?? 10;
      const targetMomo = plan["TZ-MOMO-01"]?.totalSafeQty ?? 10;

      await chaosSeed({
        products: [
          makeTwinProduct({
            productId: "3700000001",
            skuId: "990001",
            skuCode: "TZ-SASA-01",
            title: "天真宝宝·sasa 挂件",
            priceFen: 5800,
            stockNum: targetSasa + 25,
          }),
          makeTwinProduct({
            productId: "3700000002",
            skuId: "990002",
            skuCode: "TZ-PAPA-01",
            title: "天真宝宝·papa 桌面摆件",
            priceFen: 6800,
            stockNum: targetPapa,
          }),
          makeTwinProduct({
            productId: "3700000003",
            skuId: "990003",
            skuCode: "TZ-MOMO-01",
            title: "天真宝宝·momo 钥匙扣",
            priceFen: 4900,
            stockNum: targetMomo,
          }),
        ],
      });
      await chaosConfig({ stockBehavior: "async_30001" });

      const stockAsyncRes = await wsApi<{ updated: number; readbackMismatches: string[] }>(
        "POST",
        "/api/workstation/sync-stock",
        {},
      );
      assert(stockAsyncRes.ok && stockAsyncRes.json.ok && stockAsyncRes.json.data, `SKU 1 async_30001 sync-stock failed: ${stockAsyncRes.rawText}`);
      assert.equal(stockAsyncRes.json.data.updated, 1, `expected 1 async stock update, got ${JSON.stringify(stockAsyncRes.json.data)}`);
      assert.equal(stockAsyncRes.json.data.readbackMismatches.length, 0, "expected 0 readback mismatches on async_30001");

      const twinAfterAsync = await chaosState();
      const sasaUpdate = twinAfterAsync.stockUpdates.find(
        (u) => u.productId === "3700000001" && u.async === true && u.targetStock === targetSasa,
      );
      assert(sasaUpdate, `Expected async_30001 stock update for TZ-SASA-01 in stockUpdates: ${JSON.stringify(twinAfterAsync.stockUpdates)}`);
      const checkCompletePolled = twinAfterAsync.auditLog.some((e) => e.pathname === "/product/tproduct/checkReqComplete");
      assert(checkCompletePolled, "Expected checkReqComplete to be polled for SKU 1 async_30001");

      // Part 2b: Direct Stock Rate Limit 400012 Halt on SKU 2 (TZ-PAPA-01)
      await chaosSeed({
        products: [
          makeTwinProduct({
            productId: "3700000001",
            skuId: "990001",
            skuCode: "TZ-SASA-01",
            title: "天真宝宝·sasa 挂件",
            priceFen: 5800,
            stockNum: targetSasa,
          }),
          makeTwinProduct({
            productId: "3700000002",
            skuId: "990002",
            skuCode: "TZ-PAPA-01",
            title: "天真宝宝·papa 桌面摆件",
            priceFen: 6800,
            stockNum: targetPapa + 25,
          }),
          makeTwinProduct({
            productId: "3700000003",
            skuId: "990003",
            skuCode: "TZ-MOMO-01",
            title: "天真宝宝·momo 钥匙扣",
            priceFen: 4900,
            stockNum: targetMomo,
          }),
        ],
      });
      await chaosConfig({ stockBehavior: "rate_limit_400012" });

      const stock400012Res = await wsApi("POST", "/api/workstation/sync-stock", {});
      assert(!stock400012Res.ok || !stock400012Res.json.ok, "Expected sync-stock to halt cleanly on SKU 2 400012");
      assert(
        /CAPTCHA_REQUIRED|安全验证|400012/i.test(stock400012Res.json.message ?? stock400012Res.rawText),
        `Expected 400012/CAPTCHA_REQUIRED halt, got: ${stock400012Res.rawText}`,
      );

      const statusAfterStock = await wsStatus();
      assert.equal(
        statusAfterStock.riskPaused?.kind,
        "captcha",
        `Expected riskPaused.kind=captcha after 400012 halt, got ${JSON.stringify(statusAfterStock.riskPaused)}`,
      );

      // Clean up stockBehavior & resume riskPause before A6
      await chaosConfig({ stockBehavior: "ok" });
      await wsApi("POST", "/api/workstation/risk-pause/resume");

      return {
        cancelledTrackingNos: twinAfterCancel.cancelledTrackingNos,
        unpickedCloudStatus: cardUnpicked.packageStatus,
        pickedUpCloudAftersaleState: cardPickedUp.aftersaleState,
        sku1Async30001TargetStock: targetSasa,
        checkReqCompletePolled: checkCompletePolled,
        sku2HaltedOn400012: true,
      };
    });

    // ========================================================================
    // A6: Zero-Click 4-Jump Export Center + Hot-Folder Atomic Ingest + `sms` Fail-Closed
    // ========================================================================
    await runScenario("A6", "Zero-Click Export Center + Hot-Folder Atomic Ingest + sms Fail-Closed", async () => {
      await chaosReset();
      const a6Orders = Array.from({ length: 6 }, (_, i) =>
        makeTwinOrder({
          orderId: makeOrderId(6, i + 1),
          skuCode: SIM_STYLES[i % SIM_STYLES.length]!.skuCode,
          productId: SIM_STYLES[i % SIM_STYLES.length]!.productId,
          productName: SIM_STYLES[i % SIM_STYLES.length]!.name,
          paidFen: SIM_STYLES[i % SIM_STYLES.length]!.priceFen,
        }),
      );
      const a6ParcelOrder = makeOrderId(6, 1);
      await chaosSeed({
        products: baseProducts,
        addresses: baseAddresses,
        orders: a6Orders,
        aftersales: [],
        parcels: [
          makeTwinParcel({
            orderId: a6ParcelOrder,
            trackingNo: "YD770060001001",
            pickedUp: true,
          }),
        ],
        shippingBills: [],
      });

      const processedDir = path.join(hotFolderDir, "processed");

      // Step 1: Zero-click orders export -> downloads into hotFolderDir (deferred unpaired until refunds CSV arrives)
      const expOrdersRes = await wsApi<{
        ok: boolean;
        status: string;
        taskId?: string;
        fileName?: string;
        savedPath?: string;
        reason?: string;
      }>("POST", "/api/workstation/export/trigger", { reportKind: "orders", lookbackDays: 7 });
      assert(expOrdersRes.ok && expOrdersRes.json.ok && expOrdersRes.json.data, `orders export failed: ${expOrdersRes.rawText}`);
      const expOrders = expOrdersRes.json.data;
      assert.equal(expOrders.status, "downloaded", `expected orders export downloaded, got ${JSON.stringify(expOrders)}`);
      assert(expOrders.savedPath, "orders export missing savedPath");

      const ordersFileBase = path.basename(expOrders.savedPath);
      const ordersFilePath = fs.existsSync(expOrders.savedPath)
        ? expOrders.savedPath
        : path.join(processedDir, ordersFileBase);
      assert(fs.existsSync(ordersFilePath), `orders export file not found at ${expOrders.savedPath}`);
      const ordersBytes = fs.readFileSync(ordersFilePath);
      assert(ordersBytes.length > 0, "orders export file is empty");

      // Step 2: Zero-click parcels export -> downloads REAL DEFLATE `.xlsx` (PK header) & auto-ingests!
      const expParcelsRes = await wsApi<{
        ok: boolean;
        status: string;
        fileName?: string;
        savedPath?: string;
      }>("POST", "/api/workstation/export/trigger", { reportKind: "parcels", lookbackDays: 7 });
      assert(expParcelsRes.ok && expParcelsRes.json.ok && expParcelsRes.json.data, `parcels export failed: ${expParcelsRes.rawText}`);
      const expParcels = expParcelsRes.json.data;
      assert.equal(expParcels.status, "downloaded", `expected parcels export downloaded, got ${JSON.stringify(expParcels)}`);
      assert(expParcels.savedPath, "parcels export missing savedPath");

      const parcelsFileBase = path.basename(expParcels.savedPath);
      const parcelsFilePath = fs.existsSync(expParcels.savedPath)
        ? expParcels.savedPath
        : path.join(processedDir, parcelsFileBase);
      assert(fs.existsSync(parcelsFilePath), `parcels export .xlsx not found at ${expParcels.savedPath}`);
      const parcelsBytes = fs.readFileSync(parcelsFilePath);
      const isDeflateXlsx =
        parcelsBytes.length >= 4 &&
        parcelsBytes[0] === 0x50 &&
        parcelsBytes[1] === 0x4b &&
        parcelsBytes[2] === 0x03 &&
        parcelsBytes[3] === 0x04;
      assert(isDeflateXlsx, `Expected real DEFLATE .xlsx (PK header) for parcels export, got ${parcelsFileBase}`);

      // Step 3: Pair orders export with canonical Doudian aftersales CSV -> atomic <=250 chunked commit
      const pairCsvName = "aftersales_pair_a6.csv";
      const pairCsvPath = path.join(hotFolderDir, pairCsvName);
      const pairCsvContent = `\uFEFF售后单号,子订单编号,售后状态,退款原因\nAS_A6_PAIR_01,${makeOrderId(6, 999)},售后关闭,配对核验\n`;
      fs.writeFileSync(pairCsvPath, pairCsvContent, "utf8");

      const scan1 = await wsApi<{
        scannedFiles: number;
        skippedDuplicateFiles: number;
        ingestedFiles: Array<{ fileName: string; kind: string; rowCount: number }>;
        committedOrders: number;
        errors: string[];
      }>("POST", "/api/workstation/csv-hotfolder/scan");
      assert(scan1.ok && scan1.json.ok && scan1.json.data, `hot-folder scan 1 failed: ${scan1.rawText}`);
      assert.equal(scan1.json.data.errors.length, 0, `hot-folder scan 1 errors: ${JSON.stringify(scan1.json.data.errors)}`);
      assert(
        scan1.json.data.committedOrders >= 6,
        `expected >= 6 committed orders from hot-folder ingest, got ${JSON.stringify(scan1.json.data)}`,
      );

      // Step 4: Re-drop identical orders + pair CSV + parcels .xlsx -> verify SHA-256 dedup skips all 3!
      fs.writeFileSync(path.join(hotFolderDir, ordersFileBase), ordersBytes);
      fs.writeFileSync(pairCsvPath, pairCsvContent, "utf8");
      fs.writeFileSync(path.join(hotFolderDir, parcelsFileBase), parcelsBytes);
      const scan2 = await wsApi<{
        skippedDuplicateFiles: number;
        committedOrders: number;
        committedLogistics: number;
      }>("POST", "/api/workstation/csv-hotfolder/scan");
      assert(scan2.ok && scan2.json.ok && scan2.json.data, `hot-folder scan 2 failed: ${scan2.rawText}`);
      assert(
        scan2.json.data.skippedDuplicateFiles >= 3,
        `expected SHA-256 dedup skippedDuplicateFiles >= 3, got ${JSON.stringify(scan2.json.data)}`,
      );
      assert.equal(scan2.json.data.committedOrders, 0, "SHA-256 duplicate scan must commit 0 orders");
      assert.equal(scan2.json.data.committedLogistics, 0, "SHA-256 duplicate scan must commit 0 logistics");

      // Step 5: Arm `exportGate` SMS on `aftersales` -> assert Fail-Closed `needs_human_verify` & zero retry loop
      await chaosConfig({
        exportGate: {
          reportKind: "aftersales",
          verifyType: "sms",
          message: "需要短信验证",
        },
      });
      const auditLenBeforeSms = (await chaosState()).auditLog.length;

      const expAfterRes = await wsApi<{
        ok: boolean;
        status: string;
        verifyType?: string;
        reason?: string;
      }>("POST", "/api/workstation/export/trigger", { reportKind: "aftersales", lookbackDays: 7 });
      assert(expAfterRes.ok && expAfterRes.json.ok && expAfterRes.json.data, `aftersales export HTTP failed: ${expAfterRes.rawText}`);
      const expAfter = expAfterRes.json.data;
      assert.equal(expAfter.ok, false, `expected aftersales export ok=false under sms gate, got ${JSON.stringify(expAfter)}`);
      assert.equal(expAfter.status, "needs_human_verify", `expected status=needs_human_verify, got ${JSON.stringify(expAfter)}`);
      assert.equal(expAfter.verifyType, "sms", `expected verifyType=sms, got ${JSON.stringify(expAfter)}`);

      const newAuditEntries = (await chaosState()).auditLog.slice(auditLenBeforeSms);
      const afterExportHits = newAuditEntries.filter((e) => e.pathname.includes("/shopuser/aftersale/export"));
      assert(
        afterExportHits.length <= 2,
        `Expected zero retry loop on sms verify gate, got ${afterExportHits.length} hits`,
      );

      // Disarm & resume for A7
      await chaosConfig({ exportGate: null });
      await wsApi("POST", "/api/workstation/risk-pause/resume");

      return {
        ordersExportFile: ordersFileBase,
        parcelsXlsxFile: parcelsFileBase,
        parcelsIsDeflateXlsx: isDeflateXlsx,
        committedOrders: scan1.json.data.committedOrders,
        dedupSkippedFiles: scan2.json.data.skippedDuplicateFiles,
        smsGateStatus: expAfter.status,
        smsGateVerifyType: expAfter.verifyType,
        smsGateHits: afterExportHits.length,
      };
    });

    // ========================================================================
    // A7: CSRF `10010` Auto-Refresh + `10008` `AUTH_EXPIRED` Halt
    // ========================================================================
    await runScenario("A7", "CSRF 10010 Auto-Refresh + 10008 AUTH_EXPIRED Halt", async () => {
      await chaosReset();
      await chaosSeed({
        products: baseProducts,
        addresses: baseAddresses,
        orders: [
          makeTwinOrder({
            orderId: makeOrderId(7, 1),
            skuCode: "TZ-SASA-01",
            productId: "3700000001",
            productName: "天真宝宝·sasa 挂件",
          }),
        ],
        aftersales: [],
        parcels: [],
        shippingBills: [],
      });

      // Part 1: CSRF 10010 auto-refresh (triggered on POST /after_sale/pc/list during sync-orders)
      const stateBeforeCsrf = await chaosState();
      const auditLenBeforeCsrf = stateBeforeCsrf.auditLog.length;
      const tokenBeforeCsrf = stateBeforeCsrf.csrfToken;

      await chaosConfig({ csrfRotateOnce: true, authExpired: false });
      const csrfSync = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
      assert(csrfSync.ok && csrfSync.json.ok, `Expected sync-orders to auto-refresh CSRF 10010 and succeed: ${csrfSync.rawText}`);

      const stateAfterCsrf = await chaosState();
      const csrfAuditSlice = stateAfterCsrf.auditLog.slice(auditLenBeforeCsrf);
      const saw10010 = csrfAuditSlice.some((e) => String(e.note ?? "").startsWith("csrf_rotate_once_10010"));
      const refreshedViaIndex = csrfAuditSlice.some((e) => e.pathname === "/common/index/index");
      const tokenRotated = Boolean(stateAfterCsrf.csrfToken && stateAfterCsrf.csrfToken !== tokenBeforeCsrf);
      const idxRotate = csrfAuditSlice.findIndex((e) => e.pathname === "/common/index/index");
      const postRotateSlice = idxRotate >= 0 ? csrfAuditSlice.slice(idxRotate + 1) : [];
      const sawStrictRejectAfterRotate = postRotateSlice.some((e) =>
        String(e.note ?? "").startsWith("csrf_strict_reject_10010"),
      );
      const postRetrySucceeded =
        idxRotate >= 0 &&
        !sawStrictRejectAfterRotate &&
        postRotateSlice.some((e) => e.method === "POST" && e.status === 200 && !String(e.note ?? "").includes("csrf"));
      assert(saw10010, `Expected 10010 trigger in auditLog: ${JSON.stringify(csrfAuditSlice)}`);
      assert(
        refreshedViaIndex && tokenRotated,
        `Expected /common/index/index CSRF refresh + token rotation (refreshed=${refreshedViaIndex}, before=${tokenBeforeCsrf}, after=${stateAfterCsrf.csrfToken})`,
      );
      assert(
        postRetrySucceeded,
        `Expected retried POST request to succeed under strictCsrfValidation=true after token rotation: ${JSON.stringify(csrfAuditSlice)}`,
      );

      // Part 2: 10008 AUTH_EXPIRED Fail-Closed halt & zero blind retries
      const auditLenBeforeAuth = stateAfterCsrf.auditLog.length;
      await chaosConfig({ authExpired: true, csrfRotateOnce: false });

      const authSync = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
      assert(!authSync.ok || !authSync.json.ok, "Expected sync-orders to fail on AUTH_EXPIRED");
      assert(
        /AUTH_EXPIRED|登录已失效|登录失效/i.test(authSync.json.message ?? authSync.rawText),
        `Expected AUTH_EXPIRED error, got: ${authSync.rawText}`,
      );

      const statusAuth = await wsStatus();
      assert.equal(
        statusAuth.riskPaused?.kind,
        "auth_expired",
        `Expected riskPaused.kind=auth_expired, got ${JSON.stringify(statusAuth.riskPaused)}`,
      );

      const authAuditSlice = (await chaosState()).auditLog.slice(auditLenBeforeAuth);
      const pathCounts = new Map<string, number>();
      for (const e of authAuditSlice) {
        if (!e.pathname) continue;
        pathCounts.set(e.pathname, (pathCounts.get(e.pathname) ?? 0) + 1);
      }
      const maxHitsPerPath = Math.max(0, ...pathCounts.values());
      assert(
        maxHitsPerPath <= 2,
        `Expected zero blind retries on AUTH_EXPIRED, got path counts: ${JSON.stringify(Object.fromEntries(pathCounts))}`,
      );

      // Clean up
      await chaosConfig({ authExpired: false });
      await wsApi("POST", "/api/workstation/risk-pause/resume");

      return {
        saw10010,
        strictCsrfValidation: true,
        csrfRefreshedViaCommonIndex: refreshedViaIndex,
        csrfRetryPostSucceeded: postRetrySucceeded,
        csrfTokenBefore: tokenBeforeCsrf,
        csrfTokenAfter: stateAfterCsrf.csrfToken,
        authExpiredRiskPaused: statusAuth.riskPaused?.kind,
        maxHitsPerPathOnAuthExpired: maxHitsPerPath,
      };
    });
  } finally {
    // ========================================================================
    // Guaranteed Teardown (NEVER touch 3880/3881/.local-dev/wxtz-doudian-workstation)
    // ========================================================================
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    await runCleanup();
  }

  // ==========================================================================
  // Summary Report (Human-Readable Table + Structured JSON)
  // ==========================================================================
  const totalMs = Math.round(performance.now() - suiteStartedAt);
  const passed = results.filter((r) => r.ok).length;
  const allIds = ["A1", "A2", "A3", "A4", "A5", "A6", "A7"];
  const allPassed = allIds.every((id) => results.some((r) => r.id === id && r.ok));

  console.log("\n=== Plan A High-Fidelity Digital Twin Simulation Report ===");
  console.log("| ID | Status | Duration | Scenario |");
  console.log("|---|---|---|---|");
  for (const r of results) {
    console.log(`| ${r.id} | ${r.ok ? "PASS" : "FAIL"} | ${r.ms}ms | ${r.name} |`);
  }
  console.log(`\nTotal: ${passed}/${results.length} passed in ${totalMs}ms (overall=${allPassed ? "PASS" : "FAIL"})\n`);

  const summaryJson = {
    suite: "plan-a-doudian-digital-twin",
    ok: allPassed,
    passed,
    total: results.length,
    totalMs,
    results,
  };
  console.log(JSON.stringify(summaryJson, null, 2));

  if (!allPassed) {
    if (wsLogs.length > 0) {
      console.error("\n--- Recent Workstation Logs ---\n" + wsLogs.slice(-25).join("\n"));
    }
    if (cloudLogs.length > 0) {
      console.error("\n--- Recent Cloud Logs ---\n" + cloudLogs.slice(-25).join("\n"));
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("[plan-a] Fatal runner error:", err);
  process.exitCode = 1;
});

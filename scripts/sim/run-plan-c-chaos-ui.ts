#!/usr/bin/env node
/**
 * Plan C: Network Chaos Proxy + Dirty-Data Fuzzing + Real `ego lite` Admin Console UI E2E Runner.
 * Usage: node scripts/sim/run-plan-c-chaos-ui.ts [--only=c1,c2,c3]
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  COLLECTIONS,
  isCorruptedExcelOrderId,
  parseDouyinSpreadsheetBuffer,
  type DoudianDeltaProbeSnapshot,
} from "@wxtz/shared";
import {
  DoudianEgoCdpDriver,
  createWorkstationServer,
  parseDoudianAftersaleListJson,
  parseDoudianShippingBillJson,
  type EgoBrowserTransport,
  type PassiveCaptureResult,
} from "@wxtz/workstation";
import {
  decodeCsvBytes,
  mapDouyinOrderRows,
  mapDouyinRefundRows,
  parseCsvText,
  parseSpreadsheetBytes,
} from "../../packages/admin/src/sharedDoudianCsvParse.js";
import {
  SimHttpClient,
  buildIsolatedEnv,
  parseOnlyFilter,
  readDbSnapshot,
  sleep,
  startIsolatedServer,
  type IsolatedServerHandle,
} from "./_lib/cloudSim.ts";
import { closeDedicatedEgoSpace, runEgoBrowserScript } from "./_lib/twinStack.ts";

const DEV_HOST = "127.0.0.1";
const DEV_PORT = Number(process.env.WXTZ_PLAN_C_DEV_PORT || 3897);
const PROXY_PORT = Number(process.env.WXTZ_PLAN_C_PROXY_PORT || 3896);
const WS_PORT = Number(process.env.WXTZ_PLAN_C_WS_PORT || 3887);
const ADMIN_PASSCODE = "PlanCChaosPass!2026";
const EGO_SPACE_NAME = "wxtz-plan-c-admin-ui";

interface ActiveRes {
  ws: ReturnType<typeof createWorkstationServer> | null;
  chaosProxy: { close: () => Promise<void> } | null;
  egoSpaceTouched: boolean;
}

const csvEscape = (v: string | number): string => (/[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

function encodeGb18030(utf8Text: string): Uint8Array {
  const out = execFileSync("python3", ["-c", "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read().decode('utf-8').encode('gb18030'))"], {
    input: Buffer.from(utf8Text, "utf8"), maxBuffer: 20 * 1024 * 1024,
  });
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

async function startChaosProxy(upstreamApiUrl: string) {
  const config = {
    jitterMinMs: 0, jitterMaxMs: 0, transientGatewayErrorRate: 0,
    forceExpireToken: null as string | null, refreshDelayMs: 0,
    guaranteedGatewayError: null as { action: string; onCallNumber: number; status: 502 | 504 } | null,
    maxInjectedGatewayErrors: 0,
  };
  const emptyMetrics = () => ({
    totalRequests: 0, forced401Count: 0, refreshSessionCount: 0, injected502Count: 0, injected504Count: 0,
    commitChunkSizes: [] as number[], observedLatenciesMs: [] as number[], actionCounts: {} as Record<string, number>, lastSeenToken: "",
  });
  const metrics = emptyMetrics();
  const resetMetrics = () => Object.assign(metrics, emptyMetrics());

  const server = http.createServer((req, res) => {
    void (async () => {
      const t0 = Date.now();
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const rawText = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> = {};
      try { parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {}; } catch {}
      const action = typeof parsed.action === "string" ? parsed.action : "";
      const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const reqToken = (typeof parsed.adminToken === "string" ? parsed.adminToken.trim() : "") || bearer;

      metrics.totalRequests++;
      if (action) metrics.actionCounts[action] = (metrics.actionCounts[action] ?? 0) + 1;
      if (reqToken) metrics.lastSeenToken = reqToken;
      if (action === "admin.refreshSession") metrics.refreshSessionCount++;
      if (action === "admin.commitDouyinCsv") {
        const rows = (parsed.payload as Record<string, unknown> | undefined)?.orderRows;
        metrics.commitChunkSizes.push(Array.isArray(rows) ? rows.length : 0);
      }

      if (action === "admin.refreshSession" && config.refreshDelayMs > 0) await sleep(config.refreshDelayMs);
      else if (config.jitterMaxMs > 0) {
        const min = Math.max(0, config.jitterMinMs), max = Math.max(min, config.jitterMaxMs);
        const delay = min + Math.floor(Math.random() * (max - min + 1));
        if (delay > 0) await sleep(delay);
      }

      if (config.forceExpireToken && action !== "admin.refreshSession" && reqToken === config.forceExpireToken) {
        metrics.forced401Count++; metrics.observedLatenciesMs.push(Date.now() - t0);
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ ok: false, code: "FORBIDDEN", message: "AUTH_EXPIRED: 管理员令牌已失效，请刷新会话" }));
      }

      const totalInj = metrics.injected502Count + metrics.injected504Count;
      let injectStatus: 502 | 504 | null = null;
      if (config.guaranteedGatewayError && action === config.guaranteedGatewayError.action && metrics.actionCounts[action] === config.guaranteedGatewayError.onCallNumber) {
        injectStatus = config.guaranteedGatewayError.status;
      } else if (config.transientGatewayErrorRate > 0 && totalInj < config.maxInjectedGatewayErrors && action !== "admin.refreshSession" && Math.random() < config.transientGatewayErrorRate) {
        injectStatus = Math.random() < 0.5 ? 502 : 504;
      }
      if (injectStatus !== null) {
        if (injectStatus === 502) metrics.injected502Count++; else metrics.injected504Count++;
        metrics.observedLatenciesMs.push(Date.now() - t0);
        const title = injectStatus === 502 ? "502 Bad Gateway" : "504 Gateway Timeout";
        res.writeHead(injectStatus, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(`<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><p>openresty/edge-gw</p></body></html>`);
      }

      const upstream = await fetch(upstreamApiUrl, {
        method: req.method ?? "POST",
        headers: { "Content-Type": "application/json", ...(authHeader ? { Authorization: authHeader } : {}) },
        body: rawText, signal: AbortSignal.timeout(25_000),
      });
      const respBuf = Buffer.from(await upstream.arrayBuffer());
      metrics.observedLatenciesMs.push(Date.now() - t0);
      res.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8" });
      res.end(respBuf);
    })().catch((err: unknown) => {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(502, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<html><body>502 Proxy Forward Error: ${err instanceof Error ? err.message : String(err)}</body></html>`);
      }
    });
  });

  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(PROXY_PORT, DEV_HOST, () => resolve()); });
  return { server, url: `http://${DEV_HOST}:${PROXY_PORT}/wxtz-api`, config, metrics, resetMetrics, close: () => new Promise<void>((r) => server.close(() => r())) };
}

function createBaseMockTransport(overrides: Partial<EgoBrowserTransport> = {}): EgoBrowserTransport {
  const emptyCapture = (pageUrl: string, url: string, body: unknown): PassiveCaptureResult => ({
    pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false,
    captureMethod: "direct_fetch", responses: [{ url, status: 200, body }], pagesCaptured: 1, truncated: false, stopReason: "completed",
  });
  return {
    async capturePassiveJson(p) {
      if (p.directFetchKind === "orderList" || p.pageUrl.includes("/morder/")) return emptyCapture(p.pageUrl, "https://fxg.jinritemai.com/api/order/searchlist", { err_no: 0, data: [], total: 0 });
      if (p.directFetchKind === "aftersaleList" || p.pageUrl.includes("/aftersale")) return emptyCapture(p.pageUrl, "https://fxg.jinritemai.com/after_sale/pc/list", { err_no: 0, data: { items: [], total: 0 } });
      if (p.directFetchKind === "addressList" || p.pageUrl.includes("/address-list")) return emptyCapture(p.pageUrl, "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList", { err_no: 0, data: { address_list: [], normal_address_count: 0 } });
      return emptyCapture(p.pageUrl, "https://fxg.jinritemai.com/product/tproduct/list", { err_no: 0, data: [] });
    },
    async runDeltaProbe(): Promise<DoudianDeltaProbeSnapshot> {
      return { ok: true, checkedAt: Date.now(), durationMs: 25, authRedirected: false, captchaDetected: false, stockUpOrders: 0, aftersaleWaitAuditCount: 0, aftersalePlatformAutoCount: 0, aftersaleAggregateTotal: 0, parcelTotal: 0, parcelAnomalyCount: 0 };
    },
    async executeCloneListing() { throw new Error("Mock transport: executeCloneListing not used"); },
    async executeStockDrawerUpdate() { throw new Error("Mock transport: executeStockDrawerUpdate not used"); },
    async executeOnlinePostGroup() { throw new Error("Mock transport: executeOnlinePostGroup not used"); },
    async executeAddressModalPrefill() { throw new Error("Mock transport: executeAddressModalPrefill not used"); },
    ...overrides,
  };
}

async function closeWs(ws: ReturnType<typeof createWorkstationServer>): Promise<void> {
  ws.wsHub.closeAll();
  await Promise.resolve(ws.closeTransport?.());
  await new Promise<void>((r) => ws.server.close(() => r()));
}

// ============================================================================
// C1: Network Chaos Proxy + 10-Way Concurrent JWT Single-Flight Refresh
// ============================================================================
async function runC1(dev: IsolatedServerHandle, client: SimHttpClient, tmpRoot: string, active: ActiveRes) {
  console.log("\n=== [C1] Real HTTP Network Chaos Proxy + 10-Way Concurrent JWT Single-Flight + 600-Row Chunked Commit ===");
  await client.resetDev();
  const login = (await client.call<{ token: string; deviceId: string; refreshToken: string }>("admin.login", { passcode: ADMIN_PASSCODE, persistDevice: true, deviceLabel: "plan-c-c1-workstation" }, { adminToken: "" })).data!;
  const { token: initialToken, deviceId, refreshToken } = login;
  assert(initialToken && deviceId && refreshToken);
  await sleep(60);

  const proxy = await startChaosProxy(dev.apiUrl);
  active.chaosProxy = proxy;
  const c1Prefix = "790000000000000";
  const mockOrders600 = Array.from({ length: 600 }, (_, idx) => {
    const seq = String(idx + 1).padStart(4, "0"), orderId = `${c1Prefix}${seq}`;
    return {
      shop_order_id: orderId, order_status: 2, pay_amount: 5800,
      receiver_info: { post_addr: { province: { name: "浙江省" }, city: { name: "杭州市" } }, post_receiver: `买家${seq}`, post_tel: `138****${String(1000 + ((idx + 1) % 8999)).padStart(4, "0")}` },
      product_item: [{ item_order_id: orderId, merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }],
    };
  });

  const ws = createWorkstationServer({
    port: WS_PORT, host: DEV_HOST, statePath: null, queuePath: path.join(tmpRoot, "c1-task-queue.json"), dispatchCheckpointPath: null,
    workstationToken: `plan-c1-${crypto.randomBytes(8).toString("hex")}`,
    initialConfig: { cloudEndpointUrl: proxy.url, cloudAdminToken: initialToken, deviceId, deviceRefreshToken: refreshToken },
    transport: createBaseMockTransport({
      async capturePassiveJson(p) {
        const isOrders = p.directFetchKind === "orderList" || p.pageUrl.includes("/morder/");
        return {
          pageUrl: p.pageUrl, finalUrl: p.pageUrl, authRedirected: false, captchaDetected: false, captureMethod: "direct_fetch", pagesCaptured: 1, truncated: false, stopReason: "completed",
          responses: [{ url: isOrders ? "https://fxg.jinritemai.com/api/order/searchlist?page=0" : "https://fxg.jinritemai.com/after_sale/pc/list?page=0", status: 200, body: isOrders ? { err_no: 0, data: mockOrders600, total: 600 } : { err_no: 0, data: { items: [], total: 0 } } }],
        };
      },
    }),
  });
  await new Promise<void>((r, rej) => { ws.server.once("error", rej); ws.server.listen(WS_PORT, DEV_HOST, () => r()); });
  active.ws = ws;

  try {
    const wsBase = `http://${DEV_HOST}:${WS_PORT}`;
    proxy.resetMetrics();
    Object.assign(proxy.config, { forceExpireToken: initialToken, refreshDelayMs: 180, jitterMinMs: 0, jitterMaxMs: 0, transientGatewayErrorRate: 0, guaranteedGatewayError: null, maxInjectedGatewayErrors: 0 });
    const burst = await Promise.all(Array.from({ length: 10 }, () =>
      fetch(`${wsBase}/api/workstation/sync-settings`, { method: "POST", headers: { "Content-Type": "application/json", "X-Workstation-Token": ws.workstationToken }, body: "{}" })
        .then(async (r) => ({ status: r.status, json: (await r.json()) as { ok?: boolean } })),
    ));
    assert.equal(burst.filter((r) => r.status === 200 && r.json.ok).length, 10);
    assert.equal(proxy.metrics.forced401Count, 10);
    assert.equal(proxy.metrics.refreshSessionCount, 1);
    assert.notEqual(proxy.metrics.lastSeenToken, initialToken);
    const c1a = { concurrentRequests: 10, recoveredOk: 10, forced401Count: 10, refreshSessionCount: 1, tokenRotated: true };
    console.log("  [C1a PASS]", JSON.stringify(c1a));

    proxy.resetMetrics();
    Object.assign(proxy.config, { forceExpireToken: null, refreshDelayMs: 0, jitterMinMs: 200, jitterMaxMs: 1800, transientGatewayErrorRate: 0.05, guaranteedGatewayError: { action: "admin.commitDouyinCsv", onCallNumber: 2, status: 502 }, maxInjectedGatewayErrors: 2 });
    const enq = (await (await fetch(`${wsBase}/api/workstation/queue/enqueue`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Workstation-Token": ws.workstationToken },
      body: JSON.stringify({ kind: "sync_orders", payload: { pullOnly: true }, idempotencyKey: "plan-c-c1b-600-chaos" }),
    })).json()) as { ok: boolean; data: { task: { id: string } } };
    assert(enq.ok);
    const taskId = enq.data.task.id;

    let finalTask: { status: string; attempts: number; lastError?: string } | undefined;
    let finalCounts: Record<string, number> = {};
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const q = (await (await fetch(`${wsBase}/api/workstation/queue`, { headers: { "X-Workstation-Token": ws.workstationToken } })).json()) as { data: { counts: Record<string, number>; tasks: Array<{ id: string; status: string; attempts: number; lastError?: string }> } };
      finalCounts = q.data.counts;
      finalTask = q.data.tasks.find((t) => t.id === taskId);
      if (finalTask && ["succeeded", "dead_letter", "paused_auth", "paused_captcha"].includes(finalTask.status)) break;
      await sleep(400);
    }
    assert(finalTask?.status === "succeeded" && finalTask.attempts >= 2 && (finalCounts.dead_letter ?? 0) === 0);
    assert(proxy.metrics.injected502Count + proxy.metrics.injected504Count >= 1);
    assert(proxy.metrics.commitChunkSizes.length >= 4 && proxy.metrics.commitChunkSizes.every((n) => n > 0 && n <= 250));
    const minLat = Math.min(...proxy.metrics.observedLatenciesMs), maxLat = Math.max(...proxy.metrics.observedLatenciesMs);
    assert(minLat >= 180 && maxLat < 25_000);

    const cols = readDbSnapshot(dev.dbFile).collections;
    const extCount = (cols[COLLECTIONS.EXTERNAL_ORDER_INDEX] ?? []).filter((d) => String(d._id ?? "").startsWith(`douyin_online:${c1Prefix}`)).length;
    const c1Orders = (cols[COLLECTIONS.ORDERS] ?? []).filter((d) => String(d.externalOrderId ?? "").startsWith(c1Prefix));
    assert.equal(extCount, 600);
    assert.equal(c1Orders.length, 600);
    assert.equal(new Set(c1Orders.map((d) => String(d.externalOrderId))).size, 600);
    const c1b = { committedUniqueOrders: 600, duplicateOrders: 0, deadLetterTasks: 0, taskAttempts: finalTask.attempts, injected502Count: proxy.metrics.injected502Count, injected504Count: proxy.metrics.injected504Count, commitChunkSizes: proxy.metrics.commitChunkSizes, latencyRangeMs: [minLat, maxLat] };
    console.log("  [C1b PASS]", JSON.stringify(c1b));
    return { c1a, c1b };
  } finally {
    if (active.ws === ws) active.ws = null;
    await closeWs(ws);
    if (active.chaosProxy === proxy) active.chaosProxy = null;
    await proxy.close();
  }
}

// ============================================================================
// C2: 7-Case Dirty-Data & Protocol Fuzzing Matrix
// ============================================================================
async function runC2(dev: IsolatedServerHandle, client: SimHttpClient) {
  console.log("\n=== [C2] 7-Case Dirty-Data & Protocol Fuzzing Matrix ===");
  await client.resetDev();
  await client.loginAdmin(ADMIN_PASSCODE, "plan-c-c2-fuzz");
  const results: Record<string, unknown> = {};

  // Case 1: 500-row real GB18030 CSV
  {
    const rareNames = ["张喆", "李镕", "王䶮"] as const;
    const lines = ["子订单编号,主订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号,买家留言"];
    for (let i = 1; i <= 500; i++) {
      const seq = String(i).padStart(4, "0"), id = `760010000000000${seq}`, name = rareNames[(i - 1) % 3]!;
      lines.push([id, id, "TZ-SASA-01", 1, "￥128.50", "浙江省", "杭州市", name, `139****${String(2000 + i).padStart(4, "0")}`, `杭州市西湖区, 灵隐路${i}号\r\n3栋2单元""特快""件-${name}`].map(csvEscape).join(","));
    }
    const gbBytes = encodeGb18030(`${lines.join("\r\n")}\r\n`);
    assert.throws(() => new TextDecoder("utf-8", { fatal: true }).decode(gbBytes));
    const shared = parseDouyinSpreadsheetBuffer(gbBytes, "orders_gb18030_500.csv");
    const admin = mapDouyinOrderRows(parseCsvText(decodeCsvBytes(gbBytes)));
    assert(shared.kind === "orders" && shared.warnings.length === 0 && shared.rowCount === 500 && shared.orderRows![0]!.paidFen === 12850);
    assert.deepEqual(shared.orderRows!.slice(0, 3).map((r) => r.maskedName), [...rareNames]);
    assert(admin.errors.length === 0 && admin.rows.length === 500 && admin.rows[0]!.paidFen === 12850);
    for (let off = 0; off < 500; off += 250) {
      await client.admin("admin.commitDouyinCsv", { orderRows: shared.orderRows!.slice(off, off + 250), refundRows: [], confirmZeroRefundsToday: true });
    }
    const persisted = (readDbSnapshot(dev.dbFile).collections[COLLECTIONS.EXTERNAL_ORDER_INDEX] ?? []).filter((d) => String(d._id ?? "").startsWith("douyin_online:760010000000000")).length;
    assert.equal(persisted, 500);
    results.case1_gb18030_500 = { byteLength: gbBytes.byteLength, utf8FatalRejected: true, sharedRowCount: 500, adminRowCount: 500, persistedCount: 500 };
  }

  // Case 2: Corrupted Excel scientific-notation IDs
  {
    const sciId = "6.95123E+18", truncId = "6951234567890120000";
    assert(isCorruptedExcelOrderId(sciId) && isCorruptedExcelOrderId(truncId));
    const badCsv = `子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\n${sciId},TZ-SASA-01,1,58.00,浙江省,杭州市,周*,138****1111\n${truncId},TZ-SASA-01,1,58.00,浙江省,杭州市,吴*,138****2222`;
    const sharedBad = parseDouyinSpreadsheetBuffer(Buffer.from(badCsv, "utf8"), "bad_excel_ids.csv");
    const adminBad = mapDouyinOrderRows(parseCsvText(badCsv));
    assert((sharedBad.orderRows?.length ?? 0) === 0 && sharedBad.warnings.length === 2 && adminBad.rows.length === 0 && adminBad.errors.length === 2);
    const badRows = [
      { externalOrderId: sciId, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "周*", maskedPhone: "138****1111" },
      { externalOrderId: truncId, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "吴*", maskedPhone: "138****2222" },
    ];
    const preview = await client.admin<{ valid: boolean; blockingErrors: string[] }>("admin.previewDouyinCsv", { orderRows: badRows, refundRows: [], confirmZeroRefundsToday: true });
    assert(!preview.valid && preview.blockingErrors.length >= 2);
    const commit = await client.call("admin.commitDouyinCsv", { orderRows: badRows, refundRows: [], confirmZeroRefundsToday: true }, { allowError: true });
    assert(!commit.ok && commit.code === "VALIDATION_ERROR");
    results.case2_corrupted_excel_ids = { sharedRejectedCount: 2, adminRejectedCount: 2, serverBlocked: true };
  }

  // Case 3: 4-child partial refund split
  {
    const parentId = "7700100000000000001";
    const childIds = [1, 2, 3, 4].map((i) => `${parentId}_${i}`);
    const imp = await client.admin<{ createdPackages: number; mergedOrders: number }>("admin.commitDouyinCsv", {
      orderRows: childIds.map((cid) => ({ externalOrderId: cid, parentExternalOrderId: parentId, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****4411" })),
      refundRows: [], confirmZeroRefundsToday: true,
    });
    assert(imp.createdPackages === 1 && imp.mergedOrders === 3);
    const ref = await client.admin<{ cancelledPreMake: number }>("admin.commitDouyinCsv", {
      orderRows: [], refundRows: [{ externalOrderId: childIds[1]!, refundStatus: "refunded", stage: "confirmed", reason: "买家仅退第 2 件子单" }], confirmZeroRefundsToday: false,
    });
    assert.equal(ref.cancelledPreMake, 1);
    const cards = await Promise.all(childIds.map((cid) => client.admin<{ packageId?: string; packageStatus?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: cid })));
    assert(cards[1]!.packageStatus === "cancelled_full" && cards[0]!.packageStatus === "confirming" && cards[2]!.packageStatus === "confirming" && cards[3]!.packageStatus === "confirming");
    assert(cards[1]!.packageId !== cards[0]!.packageId && cards[0]!.packageId === cards[2]!.packageId && cards[0]!.packageId === cards[3]!.packageId);
    const surviving = (readDbSnapshot(dev.dbFile).collections[COLLECTIONS.ORDER_PACKAGES] ?? []).find((p) => p._id === cards[0]!.packageId);
    assert.deepEqual(surviving?.externalOrderIds, [childIds[0], childIds[2], childIds[3]]);
    results.case3_four_child_partial_refund = { parentId, refundedChildStatus: cards[1]!.packageStatus, survivingChildren: surviving?.externalOrderIds };
  }

  // Case 4: Unknown future aftersale status code 999
  {
    const arb = parseDoudianAftersaleListJson({ data: { items: [{ order_info: { sku_order_id: "7700999000000000001" }, after_sale_info: { after_sale_status: 999, after_sale_status_desc: "平台仲裁中" } }] } });
    assert(arb.rows.length === 1 && arb.rows[0]!.refundStatus === "refunding" && arb.rows[0]!.stage === "confirmed");
    const unk = parseDoudianAftersaleListJson({ data: { items: [{ order_info: { sku_order_id: "7700999000000000002" }, after_sale_info: { after_sale_status: 999, after_sale_status_desc: "平台未来未知态_999" } }] } });
    assert(unk.unrecognizedStatusCount === 1 && unk.rows.length === 0);
    const unkCsv = "售后单号,子订单编号,售后状态,售后原因\nAS9990001,7700999000000000002,平台未来未知态_999,未知原因";
    assert.equal(parseDouyinSpreadsheetBuffer(Buffer.from(unkCsv, "utf8"), "refunds_unknown.csv").warnings.length, 1);
    assert.equal(mapDouyinRefundRows(parseCsvText(unkCsv)).errors.length, 1);
    const driver = new DoudianEgoCdpDriver({
      transport: createBaseMockTransport({
        async capturePassiveJson(p) {
          const isAs = p.directFetchKind === "aftersaleList" || p.pageUrl.includes("/aftersale");
          return {
            pageUrl: p.pageUrl, finalUrl: p.pageUrl, authRedirected: false, captchaDetected: false, captureMethod: "direct_fetch", pagesCaptured: 1, truncated: false, stopReason: "completed",
            responses: [{ url: isAs ? "https://fxg.jinritemai.com/after_sale/pc/list" : "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: isAs ? { err_no: 0, data: { items: [{ order_info: { sku_order_id: "7700999000000000002" }, after_sale_info: { after_sale_status: 999, after_sale_status_desc: "平台未来未知态_999" } }], total: 1 } } : { err_no: 0, data: [], total: 0 } }],
          };
        },
      }),
    });
    await assert.rejects(() => driver.pullOrdersAndAftersales({ forceFull: true }), /未识别状态|Fail-Closed/);
    results.case4_unknown_aftersale_status = { arbitration999ClassifiedAs: "refunding/confirmed", driverFailClosedHalted: true };
  }

  // Case 5: Weight-difference + cancelled reversal shipping bills
  {
    const trackNo = "YT998877665544";
    assert.equal((await client.admin<{ shippedUpdated: number }>("admin.importDouyinLogistics", { rows: [{ externalOrderId: "DY_SEED_READY_01", trackingNo: trackNo, carrierCode: "yuantong", pickedUpAtMs: Date.now() - 3600_000 }] })).shippedUpdated, 1);
    const revJson = parseDoudianShippingBillJson({ data: { list: [{ id: "CANCEL_REV_01", logisticsNo: "YT000000000001", settlementAmount: "-5.50", extendMap: { charge_node: "Order_Canceled" } }] } });
    assert(revJson.cancelledRefundRowsSkipped === 0 && revJson.bills.length === 1 && revJson.bills[0]!.totalCostFen === -550);
    const billCsv = `账单编号,运单号,费用项,结算金额(元),计费时间\nBL_BASE_01,${trackNo},基础运费,5.50,2026-12-09 10:00:00\nBL_WEIGHT_02,${trackNo},续重尾差,+2.30,2026-12-09 14:00:00\nBL_REV_03,${trackNo},取消冲红,-1.50,2026-12-09 16:00:00`;
    const parsedBills = parseDouyinSpreadsheetBuffer(Buffer.from(billCsv, "utf8"), "shipping_bills_fuzz.csv");
    assert.deepEqual(parsedBills.shippingBillRows?.map((b) => b.totalCostFen), [550, 230, -150]);
    const rec1 = await client.admin<{ updatedCount: number; notFoundTrackingNos: string[] }>("admin.reconcileDouyinShippingBills", { bills: parsedBills.shippingBillRows });
    assert(rec1.updatedCount === 1 && rec1.notFoundTrackingNos.length === 0);
    assert.equal((readDbSnapshot(dev.dbFile).collections[COLLECTIONS.SHIPMENTS] ?? []).find((s) => s.trackingNo === trackNo)?.shippingCostFen, 630);
    assert.equal((await client.admin<{ updatedCount: number }>("admin.reconcileDouyinShippingBills", { bills: parsedBills.shippingBillRows })).updatedCount, 0);
    results.case5_shipping_bill_arithmetic = { netPersistedFen: 630, reimportUpdatedCount: 0 };
  }

  // Case 6: 10KB buyer note with emoji, XSS & CSV formula prefix
  {
    const xssOrderId = "7700300000000000001", xss = "<script>alert(1)</script>", emoji = "🧶✨🐻🎉手工定制包装请仔细检查";
    const hugeNote = `=CMD|' /C calc'!A0 | ${xss} | ${emoji} | ${"编织细节备注_".repeat(560)}`;
    assert(Buffer.byteLength(hugeNote, "utf8") >= 10_240);
    const noteCsv = `子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号,买家留言\n${[xssOrderId, "TZ-SASA-01", 1, "58.00", "浙江省", "杭州市", "孙*", "138****6611", hugeNote].map(csvEscape).join(",")}`;
    const parsed = parseDouyinSpreadsheetBuffer(Buffer.from(noteCsv, "utf8"), "huge_note.csv");
    const note = parsed.orderRows![0]!.buyerNote ?? "";
    assert(Buffer.byteLength(note, "utf8") >= 10_000 && note.includes(xss) && note.includes("🧶✨🐻🎉") && !note.startsWith("=CMD"));
    await client.admin("admin.commitDouyinCsv", { orderRows: parsed.orderRows, refundRows: [], confirmZeroRefundsToday: true });
    const pkg = (readDbSnapshot(dev.dbFile).collections[COLLECTIONS.ORDER_PACKAGES] ?? []).find((p) => Array.isArray(p.externalOrderIds) && p.externalOrderIds.includes(xssOrderId));
    assert(pkg && Buffer.byteLength(String(pkg.buyerNote ?? ""), "utf8") >= 10_000);
    results.case6_huge_note_xss_formula = { formulaPrefixNeutralized: true, emojisPreserved: true, persistedCleanly: true };
  }

  // Case 7: Corrupted ZIP disguised as .xlsx
  {
    const badZip = new Uint8Array(64);
    badZip.set([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0xff, 0xfe, 0xde, 0xad, 0xbe, 0xef]);
    const shared = parseDouyinSpreadsheetBuffer(badZip, "corrupted_disguised.xlsx");
    assert(shared.kind === "unknown" && shared.rowCount === 0 && shared.warnings.length > 0);
    await assert.rejects(() => parseSpreadsheetBytes(badZip));
    results.case7_corrupted_xlsx_zip = { sharedKind: shared.kind, sharedWarning: shared.warnings[0] };
  }
  return results;
}

// ============================================================================
// C3: Real `ego lite` Admin Console UI E2E
// ============================================================================
async function runC3(dev: IsolatedServerHandle, client: SimHttpClient, tmpRoot: string, c3WsToken: string, overridePath: string, active: ActiveRes) {
  console.log(`\n=== [C3] Real ego lite Admin Console UI E2E (space: "${EGO_SPACE_NAME}") ===`);
  await client.resetDev();
  const setupAdminToken = await client.loginAdmin(ADMIN_PASSCODE, "plan-c-c3-setup");

  const hotFolderDir = path.join(tmpRoot, "c3-hotfolder");
  fs.mkdirSync(hotFolderDir, { recursive: true });
  fs.writeFileSync(path.join(hotFolderDir, "orders_hotfolder_c3.csv"), "子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\n7810000000000000001,TZ-SASA-01,1,58.00,浙江省,杭州市,陈*,138****7101\n7810000000000000002,TZ-SASA-01,1,58.00,江苏省,苏州市,杨*,138****7102\n7810000000000000003,TZ-SASA-01,1,58.00,上海市,上海市,黄*,138****7103", "utf8");
  fs.writeFileSync(path.join(hotFolderDir, "refunds_hotfolder_c3.csv"), "售后单号,子订单编号,售后状态,售后原因\nAS_C3_CLOSED_01,7810000000000009999,售后关闭,买家主动撤销", "utf8");

  const c3CsvPrefix = "782000000000000";
  const c3OrdersCsvPath = path.join(tmpRoot, "c3_orders_600.csv");
  const csvLines = ["子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号"];
  for (let i = 1; i <= 600; i++) csvLines.push(`${c3CsvPrefix}${String(i).padStart(4, "0")},TZ-SASA-01,1,58.00,浙江省,杭州市,织粉${String(i).padStart(4, "0")},139****${String(3000 + (i % 6999)).padStart(4, "0")}`);
  fs.writeFileSync(c3OrdersCsvPath, `${csvLines.join("\n")}\n`, "utf8");

  let tripCaptchaNext = true;
  const ws = createWorkstationServer({
    port: WS_PORT, host: DEV_HOST, statePath: null, queuePath: null, dispatchCheckpointPath: null, workstationToken: c3WsToken,
    initialConfig: { cloudEndpointUrl: dev.apiUrl, cloudAdminToken: setupAdminToken, csvHotFolderDir: hotFolderDir, syncMode: "auto" },
    transport: createBaseMockTransport({
      async runDeltaProbe(): Promise<DoudianDeltaProbeSnapshot> {
        const cap = tripCaptchaNext; tripCaptchaNext = false;
        return { ok: !cap, checkedAt: Date.now(), durationMs: 31, authRedirected: false, captchaDetected: cap, stockUpOrders: 0, aftersaleWaitAuditCount: 0, aftersalePlatformAutoCount: 0, aftersaleAggregateTotal: 0, parcelTotal: 0, parcelAnomalyCount: 0 };
      },
    }),
  });
  await new Promise<void>((r, rej) => { ws.server.once("error", rej); ws.server.listen(WS_PORT, DEV_HOST, () => r()); });
  active.ws = ws;

  try {
    await ws.engine.runDeltaProbe();
    assert.equal(ws.engine.getSnapshot().riskPaused?.kind, "captcha");
    const wsStatusUrl = `http://${DEV_HOST}:${WS_PORT}/api/workstation/status`;
    const scriptBody = `
const fs = await import("node:fs");
const SPACE_NAME = ${JSON.stringify(EGO_SPACE_NAME)}, ADMIN_URL = ${JSON.stringify(`${dev.baseUrl}/`)}, API_URL = ${JSON.stringify(dev.apiUrl)};
const PASSCODE = ${JSON.stringify(ADMIN_PASSCODE)}, WS_PORT = ${WS_PORT}, WS_TOKEN = ${JSON.stringify(c3WsToken)}, WS_STATUS_URL = ${JSON.stringify(wsStatusUrl)};
const ORDERS_CSV_TEXT = fs.readFileSync(${JSON.stringify(c3OrdersCsvPath)}, "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const found = (await listTaskSpaces()).find((s) => s.name === SPACE_NAME);
const task = !found ? await taskSpace(SPACE_NAME) : found.ownership === "user" ? await claimTaskSpace(found.id) : found.ownership === "agentDelegatedToUser" ? await takeOverTaskSpace(found.id) : await taskSpace(found.id);
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  await page.cdp("Page.enable");
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: \`(() => {
    const wsPort = \${WS_PORT}, wsToken = \${JSON.stringify(WS_TOKEN)};
    window.__c3PageErrors = []; window.__c3ConsoleErrors = []; window.__c3CommitChunks = [];
    window.addEventListener("error", (e) => window.__c3PageErrors.push(String(e.message || e.error || "error")));
    window.addEventListener("unhandledrejection", (e) => window.__c3PageErrors.push(String(e.reason || "rejection")));
    const origErr = console.error.bind(console);
    console.error = (...a) => { const t = a.map((x) => typeof x === "string" ? x : String(x)).join(" "); if (!/favicon\\.ico/i.test(t)) window.__c3ConsoleErrors.push(t); return origErr(...a); };
    try { localStorage.setItem("wxtz_ws_token", wsToken); for (const k of ["wxtz_admin_jwt_v2", "wxtz_admin_endpoint_v2"]) { localStorage.removeItem(k); sessionStorage.removeItem(k); } } catch {}
    const OrigWS = window.WebSocket;
    window.WebSocket = function (u, p) { const nu = String(u).replace("127.0.0.1:3881", "127.0.0.1:" + wsPort); return p !== undefined ? new OrigWS(nu, p) : new OrigWS(nu); };
    window.WebSocket.prototype = OrigWS.prototype; Object.assign(window.WebSocket, OrigWS);
    const origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      const u = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (u.includes("/__dev/bootstrap")) return Promise.resolve(new Response(JSON.stringify({ ok: true, mode: "passcode-required" }), { status: 200, headers: { "Content-Type": "application/json" } }));
      if (u.includes("/wxtz-api") && typeof init?.body === "string") {
        try { const p = JSON.parse(init.body); if (p.action === "admin.commitDouyinCsv") window.__c3CommitChunks.push({ orderCount: Array.isArray(p.payload?.orderRows) ? p.payload.orderRows.length : 0, refundCount: Array.isArray(p.payload?.refundRows) ? p.payload.refundRows.length : 0, confirmZero: Boolean(p.payload?.confirmZeroRefundsToday) }); } catch {}
      }
      if (u.includes("127.0.0.1:3881")) { const rw = u.replace("127.0.0.1:3881", "127.0.0.1:" + wsPort); return origFetch(input instanceof Request ? new Request(rw, input) : rw, init); }
      return origFetch(input, init);
    };
  })();\` });
  const waitWs = async (pred, ms, desc) => { const end = Date.now() + ms; while (Date.now() < end) { const d = (await (await fetch(WS_STATUS_URL, { headers: { "X-Workstation-Token": WS_TOKEN } })).json()).data; if (pred(d)) return d; await sleep(150); } throw new Error("ws timeout: " + desc); };
  const waitEval = async (fn, ms, desc) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await page.evaluate(fn).catch(() => null); if (v) return v; await sleep(120); } throw new Error("dom timeout: " + desc); };

  await page.goto(ADMIN_URL, { timeout: 30000 });
  await waitEval(() => Boolean(document.querySelector("#authModal[open] #inpAuthPasscode")), 15000, "authModal");
  await page.evaluate(({ apiUrl, passcode }) => {
    for (const [sel, val] of [["#inpAuthEndpoint", apiUrl], ["#inpAuthPasscode", passcode]]) { const el = document.querySelector(sel); el.value = val; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); }
    document.querySelector("#btnAdminLoginSubmit").click();
  }, { apiUrl: API_URL, passcode: PASSCODE });
  await waitEval(() => !document.getElementById("authModal")?.open, 15000, "login closed");
  const bannerText = await waitEval(() => (document.getElementById("wsRiskPausedAlert")?.innerText || "").trim(), 15000, "risk banner");
  if (!/已暂停/.test(bannerText) || !/(风控|验证)/.test(bannerText)) throw new Error("banner mismatch: " + bannerText);

  await sleep(200);
  await page.evaluate(() => document.querySelector('button[data-ws-action="resume-risk-pause"]').click());
  await waitEval(() => !document.getElementById("wsRiskPausedAlert"), 15000, "banner cleared");
  const afterResume = await waitWs((d) => !d?.riskPaused, 10000, "riskPaused cleared");

  await waitEval(() => Boolean(document.getElementById("selWsSyncMode") && !document.getElementById("selWsSyncMode").disabled), 10000, "syncMode enabled");
  const setSync = async (v) => { await sleep(200); await page.evaluate((val) => { const s = document.getElementById("selWsSyncMode"); s.value = val; s.dispatchEvent(new Event("change", { bubbles: true })); }, v); return waitWs((d) => d?.config?.syncMode === v, 10000, "syncMode=" + v); };
  const sSched = await setSync("scheduled_csv"), sAuto = await setSync("auto");

  await sleep(200);
  await page.evaluate(() => document.querySelector('button[data-ws-action="scan-hotfolder"]').click());
  const sScan = await waitWs((d) => (d?.lastHotFolderScan?.ingestedFiles?.length ?? 0) >= 2, 15000, "hotfolder scan");

  await sleep(200);
  await page.evaluate(() => document.querySelector('button[data-tab="csv"]').click());
  await waitEval(() => Boolean(document.getElementById("csvOrderFile")), 10000, "csvOrderFile");
  await page.evaluate((csvText) => { const inp = document.getElementById("csvOrderFile"), dt = new DataTransfer(); dt.items.add(new File([csvText], "c3_orders_600.csv", { type: "text/csv" })); inp.files = dt.files; inp.dispatchEvent(new Event("change", { bubbles: true })); }, ORDERS_CSV_TEXT);
  await waitEval(() => (document.querySelector('label[for="csvOrderFile"]')?.textContent || "").includes("600 行"), 15000, "parsed 600");
  await sleep(200);
  await page.evaluate(() => { window.__c3CommitChunks = []; const c = document.getElementById("chkZeroRefund"); if (!c.checked) { c.checked = true; c.dispatchEvent(new Event("change", { bubbles: true })); } document.querySelector('button[data-csv-op="step12"]').click(); });
  const csvSummaryText = await waitEval(() => [...document.querySelectorAll(".transparent-box")].map((b) => (b.textContent || "").trim()).find((t) => t.includes("预检通过 600 行") && t.includes("正式建包 600 个")) || "", 45000, "csv committed");
  const tel = await page.evaluate(() => ({ commitChunks: window.__c3CommitChunks || [], pageErrors: window.__c3PageErrors || [], consoleErrors: window.__c3ConsoleErrors || [] }));
  fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true, bannerText, riskPausedAfterResume: Boolean(afterResume.riskPaused), syncModeTransitions: [sSched.config?.syncMode, sAuto.config?.syncMode], hotFolderScan: { ingestedFiles: sScan.lastHotFolderScan?.ingestedFiles?.length ?? 0, committedOrders: sScan.lastHotFolderScan?.committedOrders ?? 0, errors: sScan.lastHotFolderScan?.errors ?? [] }, csvSummaryText, ...tel }, null, 2), "utf8");
} finally { await task.finish({ keep: [] }); }`;

    active.egoSpaceTouched = true;
    const res = await runEgoBrowserScript<{ ok: boolean; riskPausedAfterResume: boolean; syncModeTransitions: string[]; hotFolderScan: { ingestedFiles: number; committedOrders: number; errors: string[] }; commitChunks: Array<{ orderCount: number }>; pageErrors: string[]; consoleErrors: string[] }>(scriptBody, {
      childEnv: buildIsolatedEnv(process.env, { WXTZ_OVERRIDE_PATH: overridePath, WXTZ_WORKSTATION_TOKEN: c3WsToken }, "plan-c"),
      timeoutMs: 150_000,
    });
    assert(res.ok && res.data?.ok, `C3 ego-browser failed: ${res.err}`);
    const d = res.data;
    assert(d.pageErrors.length === 0 && d.consoleErrors.length === 0 && !d.riskPausedAfterResume && !ws.engine.getSnapshot().riskPaused);
    assert.deepEqual(d.syncModeTransitions, ["scheduled_csv", "auto"]);
    assert(d.hotFolderScan.ingestedFiles === 2 && d.hotFolderScan.committedOrders === 3 && d.hotFolderScan.errors.length === 0);
    const chunkCounts = d.commitChunks.map((c) => c.orderCount);
    assert.deepEqual(chunkCounts, [250, 250, 100]);
    const uiOrders = (readDbSnapshot(dev.dbFile).collections[COLLECTIONS.EXTERNAL_ORDER_INDEX] ?? []).filter((x) => String(x._id ?? "").startsWith(`douyin_online:${c3CsvPrefix}`)).length;
    assert.equal(uiOrders, 600);
    return { spaceName: EGO_SPACE_NAME, riskPausedCleared: true, syncModeTransitions: d.syncModeTransitions, hotFolderScan: d.hotFolderScan, csvUploadChunkSizes: chunkCounts, uiCommittedOrdersInDb: uiOrders, pageErrors: 0, consoleErrors: 0 };
  } finally {
    if (active.ws === ws) active.ws = null;
    await closeWs(ws);
  }
}

async function main(): Promise<void> {
  const selected = parseOnlyFilter(process.argv.slice(2), ["c1", "c2", "c3"] as const);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-plan-c-"));
  const c3WsToken = `plan-c3-ws-${crypto.randomBytes(12).toString("hex")}`;
  const overridePath = path.join(tmpRoot, "locators.override.json");
  const active: ActiveRes = { ws: null, chaosProxy: null, egoSpaceTouched: false };
  let dev: IsolatedServerHandle | undefined;

  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (fromSignal = false): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (active.ws) { const w = active.ws; active.ws = null; await closeWs(w).catch(() => {}); }
      if (active.chaosProxy) { const p = active.chaosProxy; active.chaosProxy = null; await p.close().catch(() => {}); }
      if (dev) { const d = dev; dev = undefined; await d.stop().catch(() => {}); }
      if (fromSignal && active.egoSpaceTouched) {
        await closeDedicatedEgoSpace(EGO_SPACE_NAME, undefined, buildIsolatedEnv(process.env, { WXTZ_OVERRIDE_PATH: overridePath, WXTZ_WORKSTATION_TOKEN: c3WsToken }, "plan-c")).catch(() => {});
      }
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    })();
    return cleanupPromise;
  };
  const onSig = (code: number) => () => { void cleanup(true).finally(() => process.exit(code)); };
  const onInt = onSig(130), onTerm = onSig(143);
  process.on("SIGINT", onInt); process.on("SIGTERM", onTerm);

  try {
    dev = await startIsolatedServer({
      host: DEV_HOST, port: DEV_PORT, dataDir: path.join(tmpRoot, "dev-data"), runId: "plan-c-chaos-ui",
      passcode: ADMIN_PASSCODE, healthPath: "/__doctor",
      envOverrides: { WXTZ_OVERRIDE_PATH: overridePath, WXTZ_WORKSTATION_TOKEN: c3WsToken },
    });
    const client = new SimHttpClient(dev.baseUrl);
    const report: Record<string, unknown> = { ok: true, scenariosRun: [...selected], ports: { devServer: DEV_PORT, chaosProxy: PROXY_PORT, workstation: WS_PORT } };
    if (selected.has("c1")) report.c1 = await runC1(dev, client, tmpRoot, active);
    if (selected.has("c2")) report.c2 = await runC2(dev, client);
    if (selected.has("c3")) report.c3 = await runC3(dev, client, tmpRoot, c3WsToken, overridePath, active);
    console.log("\n=== PLAN C SUMMARY ===\n" + JSON.stringify(report, null, 2));
  } finally {
    process.off("SIGINT", onInt); process.off("SIGTERM", onTerm);
    await cleanup(false);
  }
}

main().catch((err: unknown) => {
  console.error("\n[PLAN C FAILED]", err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});

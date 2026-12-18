import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  isAllowedExternalEndpointUrl,
  isPrivateOrTunnelHostname,
  parseDouyinSpreadsheetBuffer,
} from "@wxtz/shared";
import { WorkstationAlertNotifier } from "../alertNotifier.ts";
import { assertValidAftersaleCapture, assertValidOrderCapture } from "../drivers/egoCdpDriver.ts";
import { DoudianOpenApiDriver, createHttpDoudianOpenApiTransport } from "../drivers/openApiDriver.ts";
import { parseDeltaProbeBodies, processRpcBookingResult } from "../egoDriver.ts";
import { buildInPageRiskFetchSnippet } from "../ego/riskGuard.ts";
import { parseDoudianAddressListJson } from "../jsonParsers.ts";
import { DispatchWalStuckError, loadDispatchCheckpoints } from "../stateStore.ts";
import { makeAftersaleJson, makeCapture, makeDraftSpec, makeMockCloud, withEngine, withTempDir, withWorkstationServer } from "./_helpers.ts";

function buildStoredOrDeflatedZip(entries: Array<{ name: string; data: Uint8Array; compress?: boolean }>): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBytes = new TextEncoder().encode(e.name);
    const method = e.compress ? 8 : 0;
    const payload = e.compress ? zlib.deflateRawSync(e.data) : e.data;
    const lfh = Buffer.alloc(30 + nameBytes.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(payload.byteLength, 18);
    lfh.writeUInt32LE(e.data.byteLength, 22);
    lfh.writeUInt16LE(nameBytes.length, 26);
    lfh.writeUInt16LE(0, 28);
    lfh.set(nameBytes, 30);
    localParts.push(lfh, payload);

    const cdh = Buffer.alloc(46 + nameBytes.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(0, 16);
    cdh.writeUInt32LE(payload.byteLength, 20);
    cdh.writeUInt32LE(e.data.byteLength, 24);
    cdh.writeUInt16LE(nameBytes.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(offset, 42);
    cdh.set(nameBytes, 46);
    centralParts.push(cdh);

    offset += lfh.byteLength + payload.byteLength;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("[W-F11a & S-F2] Hex IPv4-mapped IPv6 and SSRF endpoint checks block metadata/private targets and disable redirects", async () => {
  assert.equal(isPrivateOrTunnelHostname("::ffff:a9fe:a9fe"), true);
  assert.equal(isPrivateOrTunnelHostname("::ffff:c0a8:0101"), true);
  assert.equal(isPrivateOrTunnelHostname("::ffff:0a00:0001"), true);
  assert.equal(isPrivateOrTunnelHostname("::ffff:7f00:0001"), true);
  assert.equal(isPrivateOrTunnelHostname("open.feishu.cn"), false);

  assert.equal(isAllowedExternalEndpointUrl("https://169.254.169.254/latest/meta-data"), false);
  assert.equal(isAllowedExternalEndpointUrl("https://[::ffff:a9fe:a9fe]/latest/meta-data"), false);
  assert.equal(isAllowedExternalEndpointUrl("https://10.0.0.5/hook"), false);
  assert.equal(isAllowedExternalEndpointUrl("https://webhook.internal/hook"), false);
  assert.equal(isAllowedExternalEndpointUrl("http://127.0.0.1:8888/hook", { allowHttpLoopback: false }), false);
  assert.equal(isAllowedExternalEndpointUrl("http://127.0.0.1:8888/hook", { allowHttpLoopback: true }), true);
  assert.equal(isAllowedExternalEndpointUrl("https://open.feishu.cn/open-apis/bot/v2/hook/test-123"), true);

  let seenRedirect: RequestRedirect | undefined;
  const notifier = new WorkstationAlertNotifier({
    fetchImpl: (async (_url, init) => {
      seenRedirect = init?.redirect;
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }) as typeof fetch,
  });
  const res = await notifier.send({
    webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-123",
    kind: "risk_captcha",
    severity: "critical",
    title: "测试告警",
    message: "测试正文",
    bypassCooldown: true,
  });
  assert.equal(res.sent, true);
  assert.equal(seenRedirect, "error");
});

test("[W-F9] parseDouyinSpreadsheetBuffer enforces cumulative inflate cap and max nesting depth <= 2", () => {
  const leafCsv = Buffer.from("子订单编号,商家编码,商品数量,实付金额\n6948000000000000001,TZ-SASA-01,1,58\n", "utf8");
  const level3 = buildStoredOrDeflatedZip([{ name: "orders.csv", data: leafCsv, compress: true }]);
  const level2 = buildStoredOrDeflatedZip([{ name: "l3.xlsx", data: level3, compress: true }]);
  const level1 = buildStoredOrDeflatedZip([{ name: "l2.xlsx", data: level2, compress: true }]);
  const level0 = buildStoredOrDeflatedZip([{ name: "l1.xlsx", data: level1, compress: true }]);
  const deepRes = parseDouyinSpreadsheetBuffer(level0, "deep.xlsx", (buf, maxBytes) =>
    zlib.inflateRawSync(buf, { maxOutputLength: maxBytes ?? 50 * 1024 * 1024 }),
  );
  assert.equal(deepRes.kind, "unknown");
  assert.match(deepRes.warnings.join(" "), /嵌套层级超过/);

  const chunk = Buffer.alloc(18 * 1024 * 1024, 65);
  const innerA = buildStoredOrDeflatedZip([{ name: "a.csv", data: chunk, compress: true }]);
  const innerB = buildStoredOrDeflatedZip([{ name: "b.csv", data: chunk, compress: true }]);
  const innerC = buildStoredOrDeflatedZip([{ name: "c.csv", data: chunk, compress: true }]);
  const bomb = buildStoredOrDeflatedZip([
    { name: "a.xlsx", data: innerA, compress: true },
    { name: "b.xlsx", data: innerB, compress: true },
    { name: "c.xlsx", data: innerC, compress: true },
  ]);
  const bombRes = parseDouyinSpreadsheetBuffer(bomb, "bomb.xlsx", (buf, maxBytes) =>
    zlib.inflateRawSync(buf, { maxOutputLength: maxBytes ?? 50 * 1024 * 1024 }),
  );
  assert.equal(bombRes.kind, "unknown");
  assert.ok(bombRes.warnings.length > 0);
});

test("[W-F1 & W-F2 & W-F8] OpenAPI driver enforces write firewall when cloudEndpointUrl is empty/local, guards prefill_new, and fails closed on ambiguous delete flags", async () => {
  const cfg = { appKey: "k", appSecret: "s", accessToken: "t", baseUrl: "https://openapi-fxg.jinritemai.com" };
  let calls = 0;
  const noopTransport = {
    async call<T>(): Promise<T> {
      calls++;
      return {} as T;
    },
  };
  const emptyCloudDriver = new DoudianOpenApiDriver({
    config: cfg,
    transport: noopTransport,
    getCloudEndpointUrl: () => "",
  });
  await assert.rejects(() => emptyCloudDriver.createProductFromTemplate(makeDraftSpec()), /Fail-Closed|拦截|禁止/);
  assert.equal(calls, 0);

  const localCloudDriver = new DoudianOpenApiDriver({
    config: cfg,
    transport: noopTransport,
    getCloudEndpointUrl: () => "http://127.0.0.1:3880/api/cloud",
  });
  await assert.rejects(
    () =>
      localCloudDriver.prepareWeaverAddressSync({
        kind: "prefill_new",
        weaverId: "usr_w1",
        weaverNo: "ZJ26801",
        alias: "天真发件-ZJ26801",
        contactPhone: "13800138001",
        province: "浙江省",
        city: "杭州市",
        district: "西湖区",
        detail: "文三路100号",
      }),
    /拦截|禁止|Fail-Closed/,
  );
  assert.equal(calls, 0);

  let createCalls = 0;
  const listEntries: Array<Record<string, unknown>> = [
    { id: "a1", user_name: "天真发件-ZJ26801", is_default: 0, is_send_default: 0 },
  ];
  const guardedDriver = new DoudianOpenApiDriver({
    config: cfg,
    allowLocalDbWrite: true,
    getCloudEndpointUrl: () => "https://cloud1-d8g0zdtwsc86f0ed8.service.tcloudbase.com/wxtz-api",
    getEnvStage: () => "prod",
    transport: {
      async call<T>(method: string): Promise<T> {
        if (method === "address.list") return { addresses: listEntries, total: listEntries.length } as T;
        if (method === "address.create") { createCalls++; return { ok: true } as T; }
        return {} as T;
      },
    },
  });
  const mismatch = await guardedDriver.prepareWeaverAddressSync({
    kind: "prefill_new",
    weaverId: "usr_w2",
    weaverNo: "ZJ26802",
    alias: "天真发件-ZJ26809",
    contactPhone: "13800138002",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "文三路100号",
  });
  assert.equal(mismatch.readyForSmsInput, false);
  assert.match(mismatch.blockReason ?? "", /不一致/);
  assert.equal(createCalls, 0);

  const dup = await guardedDriver.prepareWeaverAddressSync({
    kind: "prefill_new",
    weaverId: "usr_w1",
    weaverNo: "ZJ26801",
    alias: "天真发件-ZJ26801",
    contactPhone: "13800138001",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "文三路100号",
  });
  assert.equal(dup.readyForSmsInput, false);
  assert.match(dup.blockReason ?? "", /同短码旧地址/);
  assert.equal(createCalls, 0);

  const parsedUnsafe = parseDoudianAddressListJson({
    data: {
      address_list: [
        { id: "x1", user_name: "天真发件-ZJ26803", operation_pre_check_info: { can_delete: 0 } },
      ],
    },
  });
  assert.equal(parsedUnsafe.addresses[0]!.isDefaultReturn, true);
  assert.equal(parsedUnsafe.addresses[0]!.isSendDefault, true);
  assert.equal(parsedUnsafe.addresses[0]!.canDeleteByPlatform, false);

  const lockDriver = new DoudianOpenApiDriver({
    config: cfg,
    transport: {
      async call<T>(): Promise<T> {
        return {
          addresses: [{ id: "x2", user_name: "天真发件-ZJ26805", is_default: 0, is_send_default: 0, can_delete: "false" }],
          total: 1,
        } as T;
      },
    },
  });
  const lockRes = await lockDriver.prepareWeaverAddressSync({
    kind: "verify_delete_3locks",
    weaverId: "usr_w5",
    weaverNo: "ZJ26805",
    inFlightPackageCount: 0,
  });
  assert.equal(lockRes.safeToDelete, false);
});

test("[W-F3 & W-F7c] OpenAPI pull commits refunds before failing on missing SKU, rejects duplicate aftersale pages, and classifies HTML responses", async () => {
  const cfg = { appKey: "k", appSecret: "s", accessToken: "t", baseUrl: "https://openapi-fxg.jinritemai.com" };
  const commits: Array<{ orderRows: unknown[]; refundRows: unknown[]; autoDispatchNow: unknown }> = [];
  const cloud = makeMockCloud({
    "admin.commitDouyinCsv": (payload) => {
      commits.push({
        orderRows: (payload.orderRows as unknown[]) ?? [],
        refundRows: (payload.refundRows as unknown[]) ?? [],
        autoDispatchNow: payload.autoDispatchNow,
      });
      return { ok: true, createdOrders: 0, updatedRefunds: 1 };
    },
  });

  const missingSkuDriver = new DoudianOpenApiDriver({
    config: cfg,
    cloud,
    transport: {
      async call<T>(method: string): Promise<T> {
        if (method === "order.searchList") {
          return {
            shop_order_list: [{ sku_order_id: "6948000000000000011", sku_code: "", qty: 1, pay_amount: 5800 }],
            total: 1,
          } as T;
        }
        return {
          items: [makeAftersaleJson("6948000000000000099", "退款中")],
          total: 1,
        } as T;
      },
    },
  });
  await assert.rejects(() => missingSkuDriver.pullOrdersAndAftersales(), /缺少商家编码/);
  assert.equal(commits.length, 1);
  assert.equal(commits[0]!.orderRows.length, 0);
  assert.equal(commits[0]!.refundRows.length, 1);
  assert.equal(commits[0]!.autoDispatchNow, false);

  const dupAfterDriver = new DoudianOpenApiDriver({
    config: cfg,
    transport: {
      async call<T>(method: string): Promise<T> {
        if (method === "order.searchList") return { shop_order_list: [], total: 0 } as T;
        return {
          items: [{ after_sale_info: { after_sale_id: "af_same", after_sale_status: 6, related_id: "6948000000000000099" } }],
          total: 3,
        } as T;
      },
    },
  });
  await assert.rejects(() => dupAfterDriver.pullOrdersAndAftersales(), /售后分页不完整/);

  const captchaTransport = createHttpDoudianOpenApiTransport(cfg, (async () =>
    new Response("<html><body>bdturing captcha verify</body></html>", { status: 200 })) as typeof fetch);
  await assert.rejects(() => captchaTransport.call("order.searchList", {}), /^Error: CAPTCHA_REQUIRED:/);
});

test("[W-F4, W-F5, W-F6, W-F7ab, W-F10, W-F11b] Ambiguous RPC targets, WAL corruption/race, multi-field error codes, duplicate captures, and staging missing weaverNo", async () => {
  const rpcRes = processRpcBookingResult(
    ["6948000000000001001", "6948000000000001002"],
    undefined,
    {
      ok: true,
      body: {
        code: 0,
        data: {
          fail_deliver_list: [{ shop_order_id: "6948000000000001001", reason: "地区停发" }],
          success_list: [],
        },
      },
    },
    { ok: true, body: { code: 0, data: [] } },
  );
  assert.equal(rpcRes.ambiguous, true);
  assert.deepEqual(rpcRes.failedOrderIds, ["6948000000000001001"]);

  await withTempDir("wxtz-wf6-", (dir) => {
    const walPath = path.join(dir, "wal.json");
    fs.writeFileSync(
      walPath,
      JSON.stringify([
        { weaverId: "usr_w1", weaverNo: "ZJ26001", targetOrderIds: ["6948001"], status: "submitting", startedAt: Date.now() },
        { corrupt: true },
      ]),
      "utf8",
    );
    assert.throws(() => loadDispatchCheckpoints(walPath), DispatchWalStuckError);
  });

  const delta = parseDeltaProbeBodies(
    {
      ok: true,
      bodies: {
        tabCnt: { ok: true, body: { code: 0, err_no: 50001, data: {} } },
        afCnt: { ok: true, body: { code: 0, data: {} } },
        fastTag: { ok: true, body: { code: 0, data: {} } },
        afPeek: { ok: true, body: { code: 0, data: { items: [] } } },
      },
    },
    Date.now(),
  );
  assert.equal(delta.ok, false);

  const snippet = buildInPageRiskFetchSnippet();
  const classifyRisk = new Function("window", `${snippet}; return classifyInPageRisk;`)({}) as (
    status: number,
    hdr: string,
    body: unknown,
    vc: boolean,
  ) => { kind: string; reason?: string };
  assert.equal(classifyRisk(200, "", { code: 0, err_no: 400012 }, false).kind, "captcha");
  assert.equal(classifyRisk(200, "", { code: 0, st: 10005 }, false).kind, "auth_expired");

  assert.throws(
    () =>
      assertValidOrderCapture(
        makeCapture("https://fxg.jinritemai.com/ffa/morder/order/list", [
          { url: "https://fxg.jinritemai.com/api/order/searchlist?page=0", status: 200, body: { code: 0, data: [{ sku_order_id: "o1" }], total: 2 } },
          { url: "https://fxg.jinritemai.com/api/order/searchlist?page=1", status: 200, body: { code: 0, data: [{ sku_order_id: "o1" }], total: 2 } },
        ]),
        "测试",
      ),
    /订单分页采集不完整/,
  );

  assert.throws(
    () =>
      assertValidAftersaleCapture(
        makeCapture("https://fxg.jinritemai.com/ffa/morder/aftersale/list", [
          { url: "https://fxg.jinritemai.com/after_sale/pc/list?page=0", status: 200, body: { code: 0, data: { items: [{ after_sale_id: "a1" }], total: 2 } } },
          { url: "https://fxg.jinritemai.com/after_sale/pc/list?page=1", status: 200, body: { code: 0, data: { items: [{ after_sale_id: "a1" }], total: 2 } } },
        ]),
        "测试",
      ),
    /售后分页采集不完整/,
  );

  const prevAllowWeavers = process.env.WXTZ_STAGING_DOUDIAN_ALLOWLIST_WEAVER_NOS;
  process.env.WXTZ_STAGING_DOUDIAN_ALLOWLIST_WEAVER_NOS = "ZJ26001";
  try {
    await withEngine(
      {
        cloud: makeMockCloud({
          "admin.overview": () => ({ envStage: "staging" }),
          "admin.listDoudianDispatchQueue": () => ({
            groups: [
              {
                weaverId: "usr_missing_no",
                weaverNo: "",
                doudianAddrSyncState: "synced",
                doudianAddressAlias: "天真发件-ZJ26001",
                packageCount: 1,
                unscheduledPackageCount: 1,
                commaOrderIds: "6948000001",
                unscheduledCommaOrderIds: "6948000001",
              },
            ],
          }),
        }),
        initialConfig: {
          cloudEndpointUrl: "https://staging-env.service.tcloudbase.com/wxtz-api",
          cloudAdminToken: "jwt",
          autoSkipBadAddress: true,
        },
        doudianOrigin: "https://fxg.jinritemai.com",
      },
      async ({ engine }) => {
        await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), /白名单|staging|__MISSING_WEAVER_NO__|禁止/);
      },
    );
  } finally {
    if (prevAllowWeavers === undefined) delete process.env.WXTZ_STAGING_DOUDIAN_ALLOWLIST_WEAVER_NOS;
    else process.env.WXTZ_STAGING_DOUDIAN_ALLOWLIST_WEAVER_NOS = prevAllowWeavers;
  }

  await withWorkstationServer({}, async ({ ws, req }) => {
    const origIsRunning = ws.engine.isRunning.bind(ws.engine);
    let flipped = false;
    (ws.engine as unknown as { isRunning: () => boolean }).isRunning = () => flipped || origIsRunning();
    const res = await req("/api/workstation/dispatch-wal/resolve", {
      method: "POST",
      body: { weaverId: "usr_w1", checkpointKey: "reship:pkg_1" },
    });
    assert.equal(res.status, 200);
    flipped = true;
    const busyRes = await req("/api/workstation/dispatch-wal/resolve", {
      method: "POST",
      body: { weaverId: "usr_w1", checkpointKey: "reship:pkg_1" },
    });
    assert.equal(busyRes.status, 409);
  });
});

test("Self-check refreshes cloud heartbeat before systemHealthCheck, surfaces exact non-DLQ red reason, and clears criticalHalt on resolveException", async () => {
  const callOrder: string[] = [];
  let heartbeatFresh = false;
  await withEngine(
    {
      cloud: makeMockCloud({
        "admin.getWorkstationSettings": () => ({ doudian: { driver: "ego_cdp" } }),
        "admin.workstationHeartbeat": () => {
          callOrder.push("admin.workstationHeartbeat");
          heartbeatFresh = true;
          return { ok: true, pendingCancelPickupCount: 0 };
        },
        "admin.systemHealthCheck": () => {
          callOrder.push("admin.systemHealthCheck");
          return heartbeatFresh
            ? {
                healthy: true,
                status: "green",
                checks: {
                  ledgerReconcile: { status: "green", summary: "复式账本 0 差额" },
                  deadLetters: { status: "green", summary: "外部调用死信队列为空", metrics: { openCount: 0 } },
                  taxHeadroom: { status: "green", summary: "免税额度充裕（本月 0 元）" },
                  workstationHeartbeat: { status: "green", summary: "自动发件工作站在线（0 分钟前心跳）" },
                },
              }
            : {
                healthy: false,
                status: "red",
                checks: {
                  ledgerReconcile: { status: "green", summary: "复式账本 0 差额" },
                  deadLetters: { status: "green", summary: "外部调用死信队列为空", metrics: { openCount: 0 } },
                  taxHeadroom: { status: "green", summary: "免税额度充裕（本月 0 元）" },
                  workstationHeartbeat: { status: "red", summary: "自动发件工作站已失联 45 分钟（超 30 分钟阈值）" },
                },
              };
        },
        "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      }),
      initialConfig: { cloudAdminToken: "jwt-ok", channelDriver: "doudian_openapi" },
      usesBrowserForDispatch: false,
    },
    async ({ engine }) => {
      const report = await engine.runSelfCheck({ mode: "light", force: true });
      const hbIdx = callOrder.indexOf("admin.workstationHeartbeat");
      const hcIdx = callOrder.indexOf("admin.systemHealthCheck");
      assert.ok(hbIdx >= 0 && hcIdx > hbIdx, `expected heartbeat before health check, got ${JSON.stringify(callOrder)}`);
      assert.equal(report.items.find((i) => i.id === "cloud_health")?.status, "pass");
    },
  );
});

test("Self-check surfaces exact non-DLQ red manualBacklog summary and F3-B3 Settings hint", async () => {
  await withEngine(
    {
      cloud: makeMockCloud({
        "admin.getWorkstationSettings": () => ({ doudian: { driver: "doudian_openapi" } }),
        "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
        "admin.systemHealthCheck": () => ({
          healthy: false,
          status: "red",
          checks: {
            ledgerReconcile: { status: "green", summary: "复式账本 0 差额" },
            deadLetters: { status: "green", summary: "外部调用死信队列为空", metrics: { openCount: 0 } },
            taxHeadroom: { status: "green", summary: "免税额度充裕（本月 0 元）" },
            manualBacklog: { status: "red", summary: "人工待处理 22 项（滞留单 20 / 复审 2）" },
          },
        }),
        "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      }),
      initialConfig: { cloudAdminToken: "jwt-ok", channelDriver: "doudian_openapi" },
      usesBrowserForDispatch: false,
    },
    async ({ engine }) => {
      const report = await engine.runSelfCheck({ mode: "light", force: true });
      const ch = report.items.find((i) => i.id === "cloud_health");
      assert.equal(ch?.status, "fail");
      assert.match(ch?.summary ?? "", /人工待处理 22 项/);
      assert.match(ch?.detail ?? "", /人工待处理 22 项/);
      assert.match(ch?.hint ?? "", /设置 → 更多设置/);
      assert.doesNotMatch(ch?.hint ?? "", /系统配置 → 5/);
    },
  );
});

test("Resolving a daily_slot_exhausted card immediately fires a heartbeat clearing criticalHaltReason", async () => {
  const heartbeats: Array<Record<string, unknown>> = [];
  await withEngine(
    {
      cloud: makeMockCloud({
        "admin.workstationHeartbeat": (p) => {
          heartbeats.push(p);
          return { ok: true, pendingCancelPickupCount: 0 };
        },
      }),
      initialConfig: { cloudAdminToken: "jwt-ok", channelDriver: "doudian_openapi" },
      usesBrowserForDispatch: false,
    },
    async ({ engine }) => {
      (engine as unknown as { exceptions: Array<{ id: string; kind: string; severity: string; title: string; detail: string; createdAt: number }> }).exceptions.push({
        id: "exc_slot_1",
        kind: "daily_slot_exhausted",
        severity: "critical",
        title: "2026-12-13 每日对账连续失败 3 次，当日已停跑",
        detail: "今日 每日对账（reconcile）已连续失败 3 次",
        createdAt: Date.now(),
      });
      await engine.sendCloudHeartbeat();
      assert.equal(heartbeats[heartbeats.length - 1]?.criticalHaltReason, "2026-12-13 每日对账连续失败 3 次，当日已停跑");

      const beforeCount = heartbeats.length;
      engine.resolveException("exc_slot_1");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(heartbeats.length, beforeCount + 1);
      assert.equal(heartbeats[heartbeats.length - 1]?.criticalHaltReason, "");
    },
  );
});

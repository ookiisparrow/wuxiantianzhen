import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";
import {
  COLLECTIONS,
  DAY_MS,
  asFen,
  asOrderId,
  asPackageId,
  asSkuCode,
  asUserId,
  type ExternalOrderIndexDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type ShipmentDoc,
  type StyleDoc,
  type UserDoc, asTrackingNo,
} from "@wxtz/shared";
import { commitDouyinImport, externalOrderIndexId, mustTransitionDoc, shipmentId } from "@wxtz/cloud";
import { WorkstationAlertNotifier } from "../alertNotifier.ts";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import type { SalesChannelAdapter } from "../channelRouter.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { runWorkstationSelfCheck } from "../selfCheck.ts";
import { DispatchWalStuckError, loadWorkstationState, saveWorkstationState } from "../stateStore.ts";
import { WorkstationTaskQueue, classifyTaskError } from "../taskQueue.ts";
import {
  makeDeltaProbe,
  makeDispatchGroup,
  makeGoodSnap,
  makeMockAdapter,
  makeMockCloud,
  makeSeededCloud,
  makeTransport,
  withEngine,
  withTempDir,
  withWorkstationServer,
} from "./_helpers.ts";

const NOW = 1_764_200_000_000;

async function setupSeededPkg(opts: {
  pkgId: string;
  orderId: string;
  extOrderId: string;
  status?: OrderPackageDoc["status"];
  shipStatus?: ShipmentDoc["status"];
  trackingNo?: string;
  aftersaleState?: OrderPackageDoc["aftersaleState"];
  aftersaleOrderIds?: string[];
  extraOrders?: Array<{ orderId: string; extOrderId: string }>;
  enforceWorldInvariants?: boolean;
}) {
  const { db, cloud } = await makeSeededCloud(NOW, opts.enforceWorldInvariants !== undefined ? { enforceWorldInvariants: opts.enforceWorldInvariants } : undefined);
  const skuCode = "TZ-SASA-01";
  const weavers = await db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live" });
  const weaverId = weavers[0]!._id;
  const allOrders = [{ orderId: opts.orderId, extOrderId: opts.extOrderId }, ...(opts.extraOrders ?? [])];
  for (const o of allOrders) {
    await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
      _id: asOrderId(o.orderId),
      channel: "douyin_online",
      doudianShopId: "D1",
      externalOrderId: o.extOrderId,
      skuCode: asSkuCode(skuCode),
      qty: 1,
      totalPaidFen: asFen(5800),
      buyerShipFeeFen: asFen(0),
      status: "paid",
      paidAt: NOW - 3600_000,
      createdAt: NOW - 3600_000,
      updatedAt: NOW - 3600_000,
    });
  }
  const style = (await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode(skuCode)))!;
  const itemsSnapshot = allOrders.map(() => ({
    skuCode: asSkuCode(skuCode),
    skuName: style.name,
    qty: 1,
    standardMin: style.standardMin,
    yarnBomSnapshot: [],
    materialCostFen: style.materialCostFen,
    craftFeeFen: style.craftFeeFen,
    yarnPoolAccrualFen: style.yarnPoolAccrualFen,
    weaverShipShareFen: style.weaverShipShareFen,
    saleType: "made_to_order" as const,
  }));
  assert.equal((await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    _id: asPackageId(opts.pkgId),
    channel: "douyin_online",
    doudianShopId: "D1",
    poolTarget: "live",
    orderIds: allOrders.map((o) => asOrderId(o.orderId)),
    externalOrderIds: allOrders.map((o) => o.extOrderId),
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot,
    totalMin: style.standardMin * allOrders.length,
    status: opts.status ?? "ready_to_ship",
    assignedWeaverId: asUserId(weaverId),
    acceptedAt: NOW - 2 * 3600_000,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "skip",
    dispatchableAt: NOW - 3600_000,
    dueAt: NOW + 5 * DAY_MS,
    ...(opts.aftersaleState ? { aftersaleState: opts.aftersaleState } : {}),
    ...(opts.aftersaleOrderIds ? { aftersaleOrderIds: opts.aftersaleOrderIds } : {}),
    version: 1,
    updatedAt: NOW - 1800_000,
  })).inserted, true);
  for (const o of allOrders) {
    await db.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: externalOrderIndexId("douyin_online", o.extOrderId),
      orderId: asOrderId(o.orderId),
      packageId: asPackageId(opts.pkgId),
      createdAt: NOW - 3600_000,
    });
  }
  if (opts.shipStatus) {
    assert.equal((await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
      _id: shipmentId(opts.pkgId),
      packageId: asPackageId(opts.pkgId),
      fulfillMode: "douyin_online",
      ...(opts.trackingNo ? { trackingNo: asTrackingNo(opts.trackingNo) } : {}),
      carrierCode: "yunda",
      pickupRetryCount: 0,
      status: opts.shipStatus,
      version: 1,
      updatedAt: NOW - 1800_000,
    })).inserted, true);
  }
  return { db, cloud, weaverId };
}

test("W2C-1 (S4-1/S5-1/S8-1): re-enabling autopilot after stop() restarts all timers and reports autopilotEnabled=true heartbeat", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  let nowMs = Date.parse("2026-12-11T15:29:00+08:00");
  let dispatchCalls = 0;
  let orderCruiseCalls = 0;
  const heartbeats: Array<{ autopilotEnabled?: unknown }> = [];

  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
    "admin.workstationHeartbeat": (p) => {
      heartbeats.push({ autopilotEnabled: p.autopilotEnabled });
      return { ok: true };
    },
  });
  const adapter = makeMockAdapter({
    async executeDispatchWave() {
      dispatchCalls++;
      return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
    },
    async pullOrdersAndAftersales() {
      orderCruiseCalls++;
      return { driver: "ego_cdp", ordersCount: 0, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [] };
    },
  }) as unknown as SalesChannelAdapter;
  const egoDriver = new DoudianEgoCdpDriver({ transport: makeTransport(), cloud });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver,
    cloud,
    nowFn: () => nowMs,
    initialConfig: {
      autopilotEnabled: true,
      autopilotMode: "full_auto",
      autoReconcileDaily: false,
      syncIntervalMin: 5,
      cloudAdminToken: "tok_test_valid",
      dispatchTimeCst: "15:30",
    },
  });

  try {
    engine.stop();
    await new Promise((r) => setImmediate(r));
    assert.equal(engine.getSnapshot().config.autopilotEnabled, false);
    const hbCountAfterStop = heartbeats.length;
    assert.equal(heartbeats[hbCountAfterStop - 1]?.autopilotEnabled, false);

    engine.updateConfig({ autopilotEnabled: true });
    assert.equal(engine.getSnapshot().config.autopilotEnabled, true);
    const intern = engine as unknown as { st: { timer?: unknown; dailyClockTimer?: unknown; heartbeatTimer?: unknown } };
    assert.ok(intern.st.timer);
    assert.ok(intern.st.dailyClockTimer);
    assert.ok(intern.st.heartbeatTimer);

    nowMs = Date.parse("2026-12-11T15:35:00+08:00");
    for (let m = 0; m < 10; m++) {
      mock.timers.tick(60_000);
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
    }

    const heartbeatsAfterResume = heartbeats.slice(hbCountAfterStop);
    assert.equal(heartbeatsAfterResume[0]?.autopilotEnabled, true);
    assert.deepEqual(
      { dispatchCalls, orderCruiseCalls, resumedHeartbeats: heartbeatsAfterResume.length },
      { dispatchCalls: 1, orderCruiseCalls: 3, resumedHeartbeats: 3 },
    );
  } finally {
    engine.dispose();
    mock.timers.reset();
  }
});

test("W2C-2 (S4-2/S5-4): persisted cloudSettings fallback, cloud auth error trips riskPaused+alert, non-auth failure exhausts daily slot with critical alert", async (t) => {
  await t.test("A: expired cloudAdminToken on heartbeat and tickDailySchedule trips source=cloud riskPaused and sends alert", async () => {
    const alerts: Array<{ title: string }> = [];
    const alertNotifier = new WorkstationAlertNotifier({
      cooldownMs: 0,
      fetchImpl: async (_url, init) => {
        alerts.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response("ok", { status: 200 });
      },
      isSimOnly: () => false,
    });
    const expiredErr = Object.assign(new Error("[FORBIDDEN] cloud session expired"), { authScope: "cloud" as const });
    const cloud = makeMockCloud({
      "admin.workstationHeartbeat": () => { throw expiredErr; },
      "admin.getSettingsSnapshot": () => { throw expiredErr; },
    });
    const t1535 = Date.parse("2026-12-11T15:35:00+08:00");
    await withEngine(
      {
        cloud,
        alertNotifier,
        nowFn: () => t1535,
        initialDailySchedule: { lastReconcileDateKey: "2026-12-11" },
        initialConfig: {
          autopilotEnabled: true,
          autopilotMode: "full_auto",
          cloudAdminToken: "expired_jwt",
          alertWebhookUrl: "https://hooks.example.com/alert",
          alertWebhookEnabled: true,
        },
      },
      async ({ engine }) => {
        assert.equal(await engine.sendCloudHeartbeat(), false);
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(engine.getSnapshot().riskPaused?.kind, "auth_expired");
        assert.equal(engine.getSnapshot().riskPaused?.source, "cloud");
        assert.ok(alerts.length > 0);
      },
    );

    const alerts2: unknown[] = [];
    const notifier2 = new WorkstationAlertNotifier({
      cooldownMs: 0,
      fetchImpl: async (_u, init) => { alerts2.push(init?.body); return new Response("ok", { status: 200 }); },
      isSimOnly: () => false,
    });
    await withEngine(
      {
        cloud,
        alertNotifier: notifier2,
        nowFn: () => t1535,
        initialDailySchedule: { lastReconcileDateKey: "2026-12-11" },
        initialConfig: {
          autopilotEnabled: true,
          autopilotMode: "full_auto",
          cloudAdminToken: "expired_jwt",
          alertWebhookUrl: "https://hooks.example.com/alert",
          alertWebhookEnabled: true,
        },
      },
      async ({ engine }) => {
        const tickRes = await engine.tickDailySchedule(t1535);
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(tickRes.triggered, "none");
        assert.equal(engine.getSnapshot().riskPaused?.source, "cloud");
        assert.ok(alerts2.length > 0);
      },
    );
  });

  await t.test("B: non-auth cloud error with empty cloudSettings records dispatch slot failures and sends critical alert at limit", async () => {
    const alerts: Array<{ severity?: string; event?: string }> = [];
    const notifier = new WorkstationAlertNotifier({
      cooldownMs: 0,
      fetchImpl: async (_u, init) => {
        alerts.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response("ok", { status: 200 });
      },
      isSimOnly: () => false,
    });
    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => { throw new Error("ECONNREFUSED cloud gateway down"); },
    });
    let nowMs = Date.parse("2026-12-11T15:35:00+08:00");
    await withEngine(
      {
        cloud,
        alertNotifier: notifier,
        nowFn: () => nowMs,
        initialDailySchedule: { lastReconcileDateKey: "2026-12-11" },
        initialConfig: {
          autopilotEnabled: true,
          autopilotMode: "full_auto",
          alertWebhookUrl: "https://hooks.example.com/alert",
          alertWebhookEnabled: true,
          dispatchTimeCst: "15:30",
        },
      },
      async ({ engine }) => {
        await engine.tickDailySchedule(nowMs);
        nowMs += 5 * 60_000;
        await engine.tickDailySchedule(nowMs);
        nowMs += 15 * 60_000;
        await engine.tickDailySchedule(nowMs);
        await new Promise((r) => setTimeout(r, 15));
        assert.ok(engine.getSnapshot().exceptions.some((e) => e.kind === "daily_slot_exhausted" && e.severity === "critical"));
        assert.ok(alerts.some((a) => a.severity === "critical"));
      },
    );
  });

  await t.test("C: persisted cloudSettings survives cold start and allows dispatch when cloud temporarily errors", async () => {
    await withTempDir("wxtz-w2c-cloudcfg-", async (dir) => {
      const statePath = path.join(dir, "state.json");
      let cloudDown = false;
      const cloud = makeMockCloud({
        "admin.getSettingsSnapshot": () => {
          if (cloudDown) throw new Error("network timeout 504");
          return { doudian: { driver: "ego_cdp", shipPolicy: "single" }, dispatch: { douyinHorizonDays: 5 } };
        },
        "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      });

      await withWorkstationServer({ statePath, transport: makeTransport(), cloudClient: cloud }, async ({ ws }) => {
        await ws.engine.syncCloudSettings();
      });
      const persisted = loadWorkstationState(statePath);
      assert.equal(persisted.cloudSettings?.doudian?.shipPolicy, "single");

      cloudDown = true;
      await withWorkstationServer(
        {
          statePath,
          transport: makeTransport(),
          cloudClient: cloud,
          initialConfig: { autopilotEnabled: true, autopilotMode: "confirm_once", autoReconcileDaily: false, dispatchTimeCst: "15:30" },
        },
        async ({ ws }) => {
          const tick = await ws.engine.tickDailySchedule(Date.parse("2026-12-11T15:35:00+08:00"));
          assert.equal(tick.triggered, "dispatch");
        },
      );
    });
  });
});

test("W2C-3 (S4-3): confirm_once and assist_fill keep dailySuccessDateKeys clean so switching to full_auto dispatches today, and assist_fill alerts", async () => {
  const g1 = makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26108", orderIds: ["6948000000000000001"] });
  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
    "admin.listDoudianDispatchQueue": () => ({ groups: [g1] }),
  });

  let dispatchCalls = 0;
  await withEngine(
    {
      cloud,
      adapterOverrides: {
        async executeDispatchWave() {
          dispatchCalls++;
          return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
      },
      initialDailySchedule: { lastReconcileDateKey: "2026-12-11" },
      initialConfig: { autopilotEnabled: true, autopilotMode: "confirm_once", dispatchTimeCst: "15:30" },
    },
    async ({ engine }) => {
      assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-11T15:30:00+08:00"))).triggered, "dispatch");
      assert.equal(dispatchCalls, 0);
      assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-11T15:31:00+08:00"))).triggered, "none");
      engine.updateConfig({ autopilotMode: "full_auto" });
      assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-11T15:33:00+08:00"))).triggered, "dispatch");
      assert.equal(dispatchCalls, 1);
    },
  );

  const alerts: unknown[] = [];
  const desktopAlerts: unknown[] = [];
  const notifier = new WorkstationAlertNotifier({
    cooldownMs: 0,
    fetchImpl: async (_u, init) => { alerts.push(JSON.parse(String(init?.body ?? "{}"))); return new Response("ok", { status: 200 }); },
    isSimOnly: () => false,
  });
  let submittedInFullAuto = 0;
  const transport = makeTransport({
    async executeOnlinePostGroup({ input }) {
      const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
      if (input.mode === "full_auto") {
        submittedInFullAuto++;
        return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: true, capturedTrackingNos: ["YD1"] };
      }
      return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, capturedTrackingNos: [] };
    },
  });
  await withTempDir("wxtz-w2c3-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "dispatch-wal.json");
    await withEngine(
      {
        cloud,
        egoDriver: new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: walPath }),
        alertNotifier: notifier,
        notifyDesktop: (a) => desktopAlerts.push(a),
        initialDailySchedule: { lastReconcileDateKey: "2026-12-11" },
        initialConfig: {
          autopilotEnabled: true,
          autopilotMode: "assist_fill",
          dispatchTimeCst: "15:30",
          alertWebhookUrl: "https://hooks.example.com/alert",
          alertWebhookEnabled: true,
        },
      },
      async ({ engine }) => {
        assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-11T15:30:00+08:00"))).triggered, "dispatch");
        await new Promise((r) => setImmediate(r));
        assert.ok(engine.getSnapshot().exceptions.some((e) => e.kind === "dispatch_ready"));
        assert.ok(alerts.length > 0 && desktopAlerts.length > 0);
        assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-11T15:31:00+08:00"))).triggered, "none");

        engine.updateConfig({ autopilotMode: "full_auto" });
        assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-11T15:33:00+08:00"))).triggered, "dispatch");
        assert.equal(submittedInFullAuto, 1);
      },
    );
  });
});

test("W2C-4 (S4-4/S5-7): taskQueue error classification and reconcileBeforeDispatch on all non-busy dispatch failures", async () => {
  assert.deepEqual(
    {
      biz400012: classifyTaskError(new Error("抖店风控拦截 biz_code_400012")),
      revokedDevice: classifyTaskError(new Error("[FORBIDDEN] 设备管理凭证已吊销，请重新登录")),
      invalidSig: classifyTaskError(new Error("[FORBIDDEN] 凭证签名无效")),
      missingCred: classifyTaskError(new Error("[FORBIDDEN] 缺少运营后台登录凭证")),
      authRedirected: classifyTaskError(new Error("auth_redirected: /login")),
      loginLost: classifyTaskError(new Error("抖店登录失效")),
      riskPausedAuth: classifyTaskError(new Error("RISK_PAUSED: 工作站处于运营后台登录失效熔断暂停态")),
      riskPausedCaptcha: classifyTaskError(new Error("RISK_PAUSED: 工作站处于安全验证熔断暂停态")),
    },
    {
      biz400012: "captcha",
      revokedDevice: "auth",
      invalidSig: "auth",
      missingCred: "auth",
      authRedirected: "auth",
      loginLost: "auth",
      riskPausedAuth: "auth",
      riskPausedCaptcha: "captcha",
    },
  );

  for (const [label, errMsgText, expectedStatus] of [
    ["paused_captcha", "CAPTCHA_REQUIRED: 滑块验证触发", "paused_captcha"],
    ["paused_auth", "[FORBIDDEN] 设备管理凭证已吊销，请重新登录", "paused_auth"],
    ["dead_letter", "network timeout 504", "dead_letter"],
  ] as const) {
    let attempt = 0;
    let sawReconcileFlag = false;
    let reconcileHookCalled = false;
    const q = new WorkstationTaskQueue({
      queuePath: null,
      maxAttempts: 1,
      reconcileBeforeDispatch: async () => { reconcileHookCalled = true; },
      executor: async (task) => {
        attempt++;
        if (attempt === 1) throw new Error(errMsgText);
        sawReconcileFlag = task.payload.reconcileBeforeDispatch === true;
        return { ok: true };
      },
    });
    try {
      q.enqueue({ kind: "dispatch", payload: { mode: "full_auto" }, idempotencyKey: `disp_${label}` });
      await q.drain();
      const snap1 = q.getSnapshot();
      assert.equal(snap1.tasks[0]?.status, expectedStatus, label);
      assert.equal(snap1.tasks[0]?.requiresReconcileBeforeRetry, true, label);
      assert.equal(snap1.tasks[0]?.payload.reconcileBeforeDispatch, true, label);
      q.resume();
      await q.drain();
      assert.equal(reconcileHookCalled, true, label);
      assert.equal(sawReconcileFlag, true, label);
    } finally {
      q.dispose();
    }
  }
});

test("W2C-5 (S4-5): POST /api/workstation/config strictly validates mode, booleans, *TimeCst, and positive ints", async () => {
  await withWorkstationServer({ transport: makeTransport(), cloudClient: makeMockCloud({}) }, async ({ req }) => {
    for (const badBody of [
      { dispatchTimeCst: "9:30" },
      { reconcileTimeCst: "25:00" },
      { morningDispatchTimeCst: "10:60" },
      { autopilotMode: "observe_only" },
      { autopilotEnabled: "false" },
      { enableAutoStockCruise: 1 },
      { syncIntervalMin: 0 },
      { syncIntervalMin: 5.5 },
      { maxFreightFen: -100 },
      { maxFreightFen: "600" },
    ]) {
      const resp = await req("/api/workstation/config", { body: badBody });
      assert.equal(resp.status, 400, `Expected HTTP 400 for ${JSON.stringify(badBody)}, got ${resp.status}`);
    }
    const okResp = await req("/api/workstation/config", {
      body: {
        autopilotMode: "full_auto",
        autopilotEnabled: true,
        enableAutoStockCruise: false,
        reconcileTimeCst: "09:30",
        morningDispatchTimeCst: "10:30",
        dispatchTimeCst: "15:30",
        syncIntervalMin: 15,
        maxFreightFen: 750,
      },
    });
    assert.equal(okResp.status, 200);
  });
});

test("W2C-6 (S5-3): non-DOM riskPaused sets manualOnly=true, persists, and blocks probeRiskRecovery until manual_resume", async () => {
  const transport = makeTransport({
    runDeltaProbe: async () => makeDeltaProbe({ ok: true, authRedirected: false, captchaDetected: false }),
    triggerExportReport: async ({ reportKind }) => ({
      ok: false,
      reportKind,
      status: "needs_human_verify",
      verifyType: "password_zip",
      exportPageUrl: "https://fxg.jinritemai.com/ffa/morder/order/export",
      reason: "导出压缩包已加密，需人工获取解压密码",
    }),
  });
  await withTempDir("wxtz-w2c-manualonly-", async (dir) => {
    const statePath = path.join(dir, "state.json");
    saveWorkstationState(statePath, {
      riskPaused: {
        kind: "captcha",
        reason: "password_zip",
        pausedAt: NOW,
        manualOnly: true,
        verifyType: "password_zip",
        triggerSource: "export_center",
      },
    });
    const loaded = loadWorkstationState(statePath);
    assert.equal(loaded.riskPaused?.manualOnly, true);
    assert.equal(loaded.riskPaused?.verifyType, "password_zip");
    assert.equal(loaded.riskPaused?.triggerSource, "export_center");
  });

  await withEngine(
    {
      transport,
      initialConfig: { autopilotEnabled: true, autoResumeAfterVerify: true },
    },
    async ({ engine }) => {
      const expRes = await engine.triggerExportAndIngest("orders");
      assert.equal(expRes.status, "needs_human_verify");
      assert.equal(engine.getSnapshot().riskPaused?.manualOnly, true);
      assert.equal((engine as unknown as { st: { riskRecoveryTimer?: unknown } }).st.riskRecoveryTimer, undefined);
      const probeRes = await engine.probeRiskRecovery();
      assert.deepEqual(probeRes, { recovered: false, reason: "manual_verify_required" });
      assert.ok(engine.getSnapshot().riskPaused);
      engine.clearRiskPause("manual_resume");
      assert.equal(engine.getSnapshot().riskPaused, undefined);
    },
  );

  await withEngine(
    {
      transport,
      adapterOverrides: {
        async executeDispatchWave() {
          throw new Error("直连提交拦截 bdturing verify_type_2001 biz_code_400012");
        },
      },
      initialConfig: { autopilotEnabled: true, autoResumeAfterVerify: true },
    },
    async ({ engine }) => {
      await assert.rejects(() => engine.executeDispatchWave(), /400012/);
      assert.equal(engine.getSnapshot().riskPaused?.manualOnly, true);
      assert.equal((engine as unknown as { st: { riskRecoveryTimer?: unknown } }).st.riskRecoveryTimer, undefined);
      assert.deepEqual(await engine.probeRiskRecovery(), { recovered: false, reason: "manual_verify_required" });
    },
  );
});

test("W2C-7 (S5-6): WorkstationAlertNotifier parses webhook business error JSON and skips cooldown on failure", async () => {
  let calls = 0;
  const notifier = new WorkstationAlertNotifier({
    cooldownMs: 15 * 60_000,
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({ errcode: 310000, errmsg: "keywords not in content" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const r1 = await notifier.send({
    webhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=testtoken123",
    enabled: true,
    kind: "risk_captcha",
    severity: "critical",
    title: "无限天真 · 抖店触发验证",
    message: "触发滑块验证",
  });
  assert.equal(r1.sent, false);
  assert.ok(r1.reason || r1.error);

  const r2 = await notifier.send({
    webhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=testtoken123",
    enabled: true,
    kind: "risk_captcha",
    severity: "critical",
    title: "无限天真 · 抖店触发验证",
    message: "重试告警",
  });
  assert.equal(r2.sent, true);
  assert.equal(calls, 2);
});

test("W2C-8 (S5-8): selfCheck escalates to allowAppRestart=true after stage-1 re-probe hang; engine counts ego-browser exit/hang errors", async () => {
  const recoverCalls: Array<{ allowAppRestart?: boolean }> = [];
  let probeAttempts = 0;
  const transport = makeTransport({
    recoverBrowserNetwork: async (opts) => {
      recoverCalls.push({ ...opts });
      return { recovered: true, stage: opts?.allowAppRestart ? "app_restart" : "network_service", detail: opts?.allowAppRestart ? "restarted app" : "restarted net" };
    },
    capturePassiveJson: async () => {
      probeAttempts++;
      if (probeAttempts <= 2) throw new Error("PageNavigationTimeoutError: timeout");
      return {
        pageUrl: "https://fxg.jinritemai.com/ffa/morder/logistics/address-list",
        finalUrl: "https://fxg.jinritemai.com/ffa/morder/logistics/address-list",
        authRedirected: false,
        captchaDetected: false,
        responses: [{ url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList", status: 200, body: { data: { address_list: [], normal_address_count: 10 } } }],
      };
    },
  });
  const egoDriver = new DoudianEgoCdpDriver({ transport });
  const report = await runWorkstationSelfCheck({
    mode: "light",
    channelDriver: "ego_cdp",
    hasCloudToken: true,
    cloud: makeMockCloud({
      "admin.systemHealthCheck": () => ({ status: "green", checks: {} }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
    }),
    egoDriver,
    syncCloudSettings: async () => ({ drifted: false, synced: true }),
    activeCriticalExceptionCount: 0,
  });
  assert.equal(recoverCalls.some((c) => c.allowAppRestart === true), true);
  assert.equal(report.items.find((i) => i.id === "doudian_session")?.status, "healed");

  const alerts: Array<{ kind: string }> = [];
  const errMsgs = ["ego-browser 退出码 1", "session closed unexpectedly", "ERR_TIMED_OUT"];
  let idx = 0;
  await withEngine(
    {
      transport: makeTransport({
        runDeltaProbe: async () => { throw new Error(errMsgs[idx++]!); },
      }),
      notifyDesktop: (a) => alerts.push({ kind: a.kind }),
      initialConfig: { desktopNotifyEnabled: true },
    },
    async ({ engine }) => {
      for (let i = 0; i < 3; i++) await assert.rejects(() => engine.runDeltaProbe());
      assert.ok(alerts.some((a) => a.kind === "browser_disconnected"));
    },
  );
});

test("W2C-9 (S5-9): prepareWeaverAddressSync resolves cloud envStage before checking local/prod write firewall", async () => {
  let prefillCalled = false;
  const cloud = makeMockCloud({ "admin.overview": () => ({ envStage: "staging" }) });
  const transport = makeTransport({
    capturePassiveJson: async (p) => ({
      pageUrl: p.pageUrl,
      finalUrl: p.pageUrl,
      authRedirected: false,
      captchaDetected: false,
      responses: [{ url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList", status: 200, body: { data: { address_list: [], normal_address_count: 1 } } }],
    }),
    executeAddressModalPrefill: async () => { prefillCalled = true; return { ok: true, readyForSmsInput: true }; },
  });
  await withEngine(
    {
      cloud,
      transport,
      doudianOrigin: "https://fxg.jinritemai.com",
      initialConfig: { cloudEndpointUrl: "https://wxtz-stg-abc123.ap-shanghai.app.tcloudbase.com/wxtz-api", cloudAdminToken: "tok_stg" },
    },
    async ({ engine }) => {
      await assert.rejects(
        () => engine.prepareWeaverAddressSync({
          kind: "prefill_new",
          weaverId: "usr_prod_real",
          weaverNo: "ZJ99999",
          alias: "D1-ZJ99999-正式织女",
          contactPhone: "13800138000",
          province: "浙江省",
          city: "杭州市",
          district: "西湖区",
          detail: "文三路 1 号",
          smartFillLine: "林姨 13800138000 浙江省杭州市西湖区文三路 1 号",
        }),
        /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
      );
      assert.equal(prefillCalled, false);
    },
  );
});

test("W2C-10 (S1-3/S1-10): CSV hot-folder post-ingest helper alerts making refunds across all paths, alerts 2x deferred unpaired orders, and uses 30d aftersales window", async () => {
  const { db, cloud } = await makeSeededCloud(NOW);
  const oidMaking = "6950000000000010001";
  await commitDouyinImport(db, {
    orderRows: [{ externalOrderId: oidMaking, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****1001" }],
    refundRows: [],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: NOW,
    nowUtcMs: NOW,
  });
  const idx = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", oidMaking));
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx!.packageId);
  assert.ok(pkg);
  const makingPath = ["confirming", "waiting_dispatch", "offered", "making"] as const;
  const makingStart = (makingPath as readonly OrderPackageDoc["status"][]).indexOf(pkg.status);
  assert.ok(makingStart >= 0, `Unexpected package status ${pkg.status}`);
  let curPkg = pkg;
  for (let i = makingStart + 1; i < makingPath.length; i++) {
    curPkg = await mustTransitionDoc(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      curPkg,
      makingPath[i]!,
      i === makingPath.length - 1 ? { assignedWeaverId: asUserId("usr_w1"), acceptedAt: NOW - 3_600_000 } : undefined,
      NOW,
    );
  }

  await withTempDir("wxtz-w2c-s110-", async (hotDir) => {
    const aftersalesWindowsDays: number[] = [];
    const alerts: Array<{ kind: string }> = [];
    const transport = makeTransport({
      drainFrontierEvents: async () => ({
        installed: true,
        wsReadyState: 1,
        events: [{ id: "export_T1", ts: NOW, kind: "export_ready", summary: "售后导出完成", rawType: "async_task_status_change", taskId: "T1" }],
      }),
      triggerExportReport: async ({ reportKind, startSec, endSec, saveDir }) => {
        if (reportKind === "aftersales") aftersalesWindowsDays.push(Math.round((endSec - startSec) / 86400));
        const fileName = `${reportKind}_T1.csv`;
        const savedPath = path.join(saveDir, fileName);
        if (reportKind === "aftersales") {
          fs.writeFileSync(savedPath, `\uFEFF子订单编号,售后状态,售后原因\r\n${oidMaking},待商家处理,定制不要了\r\n`, "utf8");
        } else {
          fs.writeFileSync(savedPath, "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n", "utf8");
        }
        return { ok: true, reportKind, status: "downloaded", taskId: "T1", fileName, savedPath };
      },
    });
    await withEngine(
      {
        cloud,
        transport,
        nowFn: () => NOW,
        notifyDesktop: (a) => alerts.push({ kind: a.kind }),
        initialConfig: { syncMode: "scheduled_csv", csvHotFolderDir: hotDir, enableFrontierPush: true, desktopNotifyEnabled: true },
        initialPendingExportTasks: { aftersales: "T1" },
      },
      async ({ engine }) => {
        await engine.pollFrontierPush();
        for (let i = 0; i < 40; i++) {
          if (!engine.isRunning() && engine.getSnapshot().lastHotFolderScan) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.ok(engine.getSnapshot().exceptions.some((e) => e.kind === "making_refund_alert" && e.externalOrderId === oidMaking));
        assert.ok(alerts.some((a) => a.kind === "making_refund"));
      },
    );

    const hotDir2 = path.join(hotDir, "unpaired");
    fs.mkdirSync(hotDir2, { recursive: true });
    fs.writeFileSync(
      path.join(hotDir2, "orders_only.csv"),
      "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n6950000000000010999,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1099\r\n",
      "utf8",
    );
    const unpairedAlerts: Array<{ kind: string }> = [];
    await withEngine(
      {
        cloud,
        transport,
        nowFn: () => NOW,
        notifyDesktop: (a) => unpairedAlerts.push({ kind: a.kind }),
        initialConfig: { syncMode: "scheduled_csv", csvHotFolderDir: hotDir2, desktopNotifyEnabled: true },
      },
      async ({ engine }) => {
        await engine.scanCsvHotFolder();
        assert.equal(unpairedAlerts.filter((a) => a.kind === "csv_unpaired_orders").length, 0);
        await engine.scanCsvHotFolder();
        assert.equal(unpairedAlerts.filter((a) => a.kind === "csv_unpaired_orders").length, 1);
        assert.ok(engine.getSnapshot().exceptions.some((e) => e.title.includes("未配对")));
      },
    );

    const hotDir3 = path.join(hotDir, "win30");
    fs.mkdirSync(hotDir3, { recursive: true });
    aftersalesWindowsDays.length = 0;
    await withEngine(
      {
        cloud,
        transport,
        nowFn: () => NOW,
        initialConfig: { syncMode: "scheduled_csv", csvHotFolderDir: hotDir3, enableAutoStockCruise: false },
      },
      async ({ engine }) => {
        await engine.runOrdersAndStockCruise({ pullOnly: true });
        assert.deepEqual(aftersalesWindowsDays, [30]);
      },
    );
  });
});

test("W2C-11 (S6-6/S6-7/S6-8): processPendingAutoCancels isolates poison pills, targets aftersaleOrderIds, and alerts on failure/already_picked_up", async () => {
  const { db, cloud } = await setupSeededPkg({
    pkgId: "pkg_poison",
    orderId: "ord_poison",
    extOrderId: "6948000000000005001",
    status: "signed",
    shipStatus: "pickup_scheduled",
    trackingNo: "YD5001",
    aftersaleState: "cancel_pickup_pending",
    aftersaleOrderIds: ["6948000000000005001"],
    enforceWorldInvariants: false,
  });
  const weavers = await db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live" });
  const weaverId = weavers[0]!._id;
  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: asOrderId("ord_good"),
    channel: "douyin_online",
    doudianShopId: "D1",
    externalOrderId: "6948000000000005002",
    skuCode: asSkuCode("TZ-SASA-01"),
    qty: 1,
    totalPaidFen: asFen(5800),
    buyerShipFeeFen: asFen(0),
    status: "paid",
    paidAt: NOW - 3600_000,
    createdAt: NOW - 3600_000,
    updatedAt: NOW - 3600_000,
  });
  assert.equal((await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    _id: asPackageId("pkg_good"),
    channel: "douyin_online",
    doudianShopId: "D1",
    poolTarget: "live",
    orderIds: [asOrderId("ord_good")],
    externalOrderIds: ["6948000000000005002"],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [(await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_poison")))!.itemsSnapshot[0]!],
    totalMin: 90,
    status: "ready_to_ship",
    assignedWeaverId: asUserId(weaverId),
    acceptedAt: NOW - 2 * 3600_000,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "skip",
    dispatchableAt: NOW - 3600_000,
    dueAt: NOW + 5 * DAY_MS,
    aftersaleState: "cancel_pickup_pending",
    aftersaleOrderIds: ["6948000000000005002"],
    version: 1,
    updatedAt: NOW - 1000_000,
  })).inserted, true);
  await db.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
    _id: externalOrderIndexId("douyin_online", "6948000000000005002"),
    orderId: asOrderId("ord_good"),
    packageId: asPackageId("pkg_good"),
    createdAt: NOW - 3600_000,
  });
  assert.equal((await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId("pkg_good"),
    packageId: asPackageId("pkg_good"),
    fulfillMode: "douyin_online",
    trackingNo: asTrackingNo("YD5002"),
    carrierCode: "yunda",
    pickupRetryCount: 0,
    status: "pickup_scheduled",
    version: 1,
    updatedAt: NOW - 1000_000,
  })).inserted, true);

  const cancelledIds: string[] = [];
  const alerts: Array<{ event?: string; severity?: string }> = [];
  const alertNotifier = new WorkstationAlertNotifier({
    cooldownMs: 0,
    nowFn: () => NOW,
    fetchImpl: async (_u, init) => { alerts.push(JSON.parse(String(init?.body ?? "{}"))); return new Response("ok", { status: 200 }); },
    isSimOnly: () => false,
  });
  await withEngine(
    {
      cloud,
      alertNotifier,
      nowFn: () => NOW,
      transport: makeTransport({
        async cancelOnlinePostPickup({ externalOrderId }) {
          cancelledIds.push(externalOrderId);
          if (externalOrderId === "6948000000000005001") return { outcome: "already_picked_up", trackingNo: "YD5001", detail: "已签收" };
          return { outcome: "cancelled", trackingNo: "YD5002", detail: "已取消" };
        },
      }),
      initialConfig: {
        cloudAdminToken: "tok",
        enableAutoStockCruise: false,
        alertWebhookEnabled: true,
        alertWebhookUrl: "https://hooks.example.com/alert",
      },
    },
    async ({ engine }) => {
      await engine.runOrdersAndStockCruise({ pullOnly: true, forceFull: true });
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(cancelledIds.includes("6948000000000005001"));
      assert.ok(cancelledIds.includes("6948000000000005002"));
      assert.ok(alerts.some((a) => a.severity === "critical"));
    },
  );

  const failAlerts: Array<{ event?: string; severity?: string }> = [];
  const failNotifier = new WorkstationAlertNotifier({
    cooldownMs: 0,
    nowFn: () => NOW,
    fetchImpl: async (_u, init) => { failAlerts.push(JSON.parse(String(init?.body ?? "{}"))); return new Response("ok", { status: 200 }); },
    isSimOnly: () => false,
  });
  await withEngine(
    {
      cloud: makeMockCloud({
        "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0, cancelPickupPendingPackageIds: ["pkg_c_fail"] }),
        "admin.overview": () => ({
          envStage: "local",
          aftersaleCases: [{ packageId: "pkg_c_fail", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["6948000000000005201"], trackingNo: "YD5201", weaverNo: "ZJ26108" }],
        }),
        "admin.confirmDouyinPickupCancelled": () => ({ ok: true }),
      }),
      alertNotifier: failNotifier,
      nowFn: () => NOW,
      transport: makeTransport({
        async cancelOnlinePostPickup() {
          return { outcome: "already_picked_up", trackingNo: "YD5201", detail: "快递已揽收，请立即在途拦截" };
        },
      }),
      initialConfig: {
        cloudAdminToken: "tok",
        enableAutoStockCruise: false,
        alertWebhookEnabled: true,
        alertWebhookUrl: "https://hooks.example.com/alert",
      },
    },
    async ({ engine }) => {
      await engine.runOrdersAndStockCruise({ pullOnly: true, forceFull: true });
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(failAlerts.some((a) => a.severity === "critical"));
    },
  );

  const extOk = "6948000000000005101";
  const extRefund = "6948000000000005102";
  const merged = await setupSeededPkg({
    pkgId: "pkg_merged",
    orderId: "ord_m1",
    extOrderId: extOk,
    extraOrders: [{ orderId: "ord_m2", extOrderId: extRefund }],
    shipStatus: "pickup_scheduled",
    trackingNo: "YD5101",
    aftersaleState: "cancel_pickup_pending",
    aftersaleOrderIds: [extRefund],
  });
  const mergedCancelled: string[] = [];
  await withEngine(
    {
      cloud: merged.cloud,
      nowFn: () => NOW,
      transport: makeTransport({
        async cancelOnlinePostPickup({ externalOrderId }) {
          mergedCancelled.push(externalOrderId);
          return { outcome: "cancelled", trackingNo: "YD5101", detail: "cancelled" };
        },
      }),
      initialConfig: { cloudAdminToken: "tok", enableAutoStockCruise: false },
    },
    async ({ engine }) => {
      await engine.runOrdersAndStockCruise({ pullOnly: true, forceFull: true });
      assert.deepEqual(mergedCancelled, [extRefund]);
    },
  );
});

test("W2C-12 (S6-14/S6-9c): cloud pendingCancelPickupCount wakes auto-cancel even when deltaProbeShortCircuited", async () => {
  const { db, cloud } = await setupSeededPkg({
    pkgId: "pkg_s6_9c",
    orderId: "ord_s6_9c",
    extOrderId: "6948000000000009301",
    shipStatus: "pickup_scheduled",
    trackingNo: "YD9301",
    aftersaleState: "pending_review",
    aftersaleOrderIds: ["6948000000000009301"],
  });
  const probe = makeDeltaProbe({
    stockUpOrders: 0,
    aftersaleWaitAuditCount: 0,
    aftersalePlatformAutoCount: 0,
    aftersaleAggregateTotal: 0,
    aftersaleListTotal: 1,
    latestAftersaleId: "as1:6:1764200000",
  });
  const cancelledIds: string[] = [];
  const transport = makeTransport({
    async runDeltaProbe() { return probe; },
    async cancelOnlinePostPickup({ externalOrderId }) {
      cancelledIds.push(externalOrderId);
      return { outcome: "cancelled", trackingNo: "YD9301", detail: "cancelled" };
    },
  });
  const egoDriver = new DoudianEgoCdpDriver({
    transport,
    cloud,
    doudianShopId: "D1",
    initialSyncCursors: { aftersaleWatermarkSec: Math.floor(NOW / 1000) },
  });
  await withEngine(
    {
      cloud,
      egoDriver,
      nowFn: () => NOW,
      initialConfig: { cloudAdminToken: "tok", enableAutoStockCruise: false },
    },
    async ({ engine }) => {
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.deepEqual(cancelledIds, []);

      await cloud.invoke("admin.confirmPendingAftersaleRefund", { packageId: "pkg_s6_9c" });
      assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s6_9c")))?.aftersaleState, "cancel_pickup_pending");

      const second = await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.equal(second.orders.captureMetrics?.deltaProbeShortCircuited, true);
      assert.deepEqual(cancelledIds, ["6948000000000009301"]);
    },
  );
});

test("W2C-13 (S7-3): stock readbackMismatch, sync_stock failure, and tax_redline send phone alerts; mismatch uses 10m retry backoff", async () => {
  let nowMs = 1_765_000_000_000;
  const alerts: Array<{ event?: string; severity?: string }> = [];
  const alertNotifier = new WorkstationAlertNotifier({
    cooldownMs: 0,
    nowFn: () => nowMs,
    fetchImpl: async (_u, init) => { alerts.push(JSON.parse(String(init?.body ?? "{}"))); return new Response("ok", { status: 200 }); },
    isSimOnly: () => false,
  });
  let stockCalls = 0;
  let shouldMismatch = true;
  let shouldThrow = false;
  await withEngine(
    {
      nowFn: () => nowMs,
      alertNotifier,
      initialConfig: {
        enableAutoStockCruise: true,
        autoCancelUnpickedRefunds: false,
        alertWebhookEnabled: true,
        alertWebhookUrl: "https://hooks.example.com/alert",
      },
      cloud: makeMockCloud({
        "admin.liveSafeStockPlan": () => ({
          "TZ-SASA-01": { readyStock: 0, craftCapacity: 0, totalSafeQty: 0, taxBrake: { brakeLevel: "hard_stop", reason: "触发免税红线" } },
        }),
        "admin.overview": () => ({ currentMonthSalesFen: 9_800_000 }),
        "admin.listCatalogStudioAssets": () => ({ styles: [{ _id: "TZ-SASA-01", doudianProductId: "P1", autoSyncDoudianStock: true }], products: [] }),
        "admin.getSettings": () => ({ dispatch: { douyinHorizonDays: 5 }, entity: {} }),
      }),
      adapterOverrides: {
        async pullOrdersAndAftersales() {
          return { driver: "ego_cdp" as const, ordersCount: 1, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [] };
        },
        async syncProductSafeStocks() {
          stockCalls++;
          if (shouldThrow) throw new Error("CDP reset during stock sync");
          return {
            driver: "ego_cdp" as const,
            updated: 0,
            skippedAligned: 0,
            readbackMismatches: shouldMismatch ? ["TZ-SASA-01 期望 0 实际 20"] : [],
            details: [],
          };
        },
      },
    },
    async ({ engine }) => {
      await engine.runSafeStockCruise();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(alerts.some((a) => a.event === "tax_redline"));
      assert.ok(alerts.some((a) => a.event === "stock_mismatch"));

      nowMs += 5 * 60_000;
      assert.equal((await engine.runOrdersAndStockCruise()).stock, undefined);
      assert.equal(stockCalls, 1);

      nowMs += 6 * 60_000;
      shouldMismatch = false;
      assert.ok((await engine.runOrdersAndStockCruise()).stock);
      assert.equal(stockCalls, 2);

      shouldThrow = true;
      await assert.rejects(() => engine.runSafeStockCruise(), /CDP reset/);
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(alerts.some((a) => a.event === "task_failed_sync_stock"));
    },
  );
});

test("W2C-14 (S7-4): deltaProbeShortCircuited still runs stock cruise after >60m or when cloud safe stock drops below last synced value", async () => {
  let nowMs = 1_765_000_000_000;
  let cloudSafeQty = 15;
  const syncedTargets: Array<{ skuCode: string; targetStock: number }> = [];
  await withEngine(
    {
      nowFn: () => nowMs,
      initialConfig: { enableAutoStockCruise: true, autoCancelUnpickedRefunds: false },
      cloud: makeMockCloud({
        "admin.liveSafeStockPlan": () => ({ "TZ-SASA-01": { readyStock: 0, craftCapacity: cloudSafeQty, totalSafeQty: cloudSafeQty } }),
        "admin.overview": () => ({ currentMonthSalesFen: 0 }),
        "admin.listCatalogStudioAssets": () => ({ styles: [{ _id: "TZ-SASA-01", doudianProductId: "P1", autoSyncDoudianStock: true }], products: [{ skuCode: "TZ-SASA-01", priceFen: 5800 }] }),
        "admin.getSettings": () => ({ dispatch: { douyinHorizonDays: 5 }, entity: {} }),
      }),
      adapterOverrides: {
        async pullOrdersAndAftersales() {
          return {
            driver: "ego_cdp" as const,
            ordersCount: 0,
            aftersalesCount: 0,
            skippedClosedAftersales: 0,
            highRiskMakingRefunds: [],
            captureMetrics: { orderPagesCaptured: 0, aftersalePagesCaptured: 0, deltaProbeShortCircuited: true, durationMs: 20 },
          };
        },
        async syncProductSafeStocks(targets: Array<{ skuCode: string; targetStock: number }>) {
          syncedTargets.push(...targets);
          return { driver: "ego_cdp" as const, updated: targets.length, skippedAligned: 0, readbackMismatches: [], details: [] };
        },
      },
    },
    async ({ engine }) => {
      await engine.runSafeStockCruise();
      assert.equal(syncedTargets.at(-1)?.targetStock, 15);

      nowMs += 10 * 60_000;
      cloudSafeQty = 0;
      const dropCruise = await engine.runOrdersAndStockCruise();
      assert.ok(dropCruise.stock, "must immediately reduce shelf stock when cloud capacity drops 15 -> 0 even within 60m");
      assert.equal(syncedTargets.at(-1)?.targetStock, 0);

      nowMs += 61 * 60_000;
      const hourlyCruise = await engine.runOrdersAndStockCruise();
      assert.ok(hourlyCruise.stock, "must run stock cruise after >60m despite deltaProbeShortCircuited");
    },
  );
});

test("W2C-15 (S7-7c): tickDailySchedule does not mark reconcile done when billCasConflictCount > 0 and retries with alert", async () => {
  let nowMs = Date.UTC(2026, 10, 25, 2, 0, 0);
  let persistedSchedule: { lastReconcileDateKey?: string } | undefined;
  let conflicts = 1;
  const alerts: Array<{ kind: string }> = [];
  await withEngine(
    {
      nowFn: () => nowMs,
      initialConfig: { autopilotEnabled: true, autoReconcileDaily: true, reconcileTimeCst: "09:30", desktopNotifyEnabled: true },
      notifyDesktop: (a) => alerts.push({ kind: a.kind }),
      onDailySchedulePersist: (s) => { persistedSchedule = s; },
      cloud: makeMockCloud({ "admin.getSettingsSnapshot": () => ({ doudian: { shipPolicy: "manual" } }) }),
      adapterOverrides: {
        async reconcileParcelsAndBills() {
          return {
            driver: "ego_cdp" as const,
            newlyPickedUp: 0,
            newlySigned: 0,
            pickupScheduledOnly: 0,
            anomaliesReported: 0,
            billsReconciled: 0,
            billsNotFound: 0,
            billCasConflictCount: conflicts,
          };
        },
      },
    },
    async ({ engine }) => {
      const t1 = await engine.tickDailySchedule(nowMs);
      assert.equal(t1.triggered, "reconcile");
      assert.equal(persistedSchedule?.lastReconcileDateKey, undefined);
      assert.ok(alerts.some((a) => a.kind === "reconcile_cas_conflict"));

      assert.equal((await engine.tickDailySchedule(nowMs + 60_000)).triggered, "none");

      conflicts = 0;
      const t2 = await engine.tickDailySchedule(nowMs + 5 * 60_000);
      assert.equal(t2.triggered, "reconcile");
      assert.equal(persistedSchedule?.lastReconcileDateKey, "2026-11-25");
    },
  );
});

test("W2C-16 & W2C-17 (S8-2/S8-3): pushException updates card in place; submitted weaver clears awaiting_confirm/freight_over_limit; reconcile preserves awaiting_confirm", async () => {
  let nowMs = NOW;
  let step = 1;
  await withEngine(
    {
      nowFn: () => nowMs,
      initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto" },
      adapterOverrides: {
        async executeDispatchWave() {
          if (step === 1) {
            return {
              driver: "ego_cdp" as const,
              dispatchedWeavers: 0,
              capturedWaybills: 0,
              blockedExceptions: 1,
              awaitingConfirmWeaverId: "usr_w_col",
              awaitingConfirmWeaverIds: ["usr_w_col"],
              details: [
                { weaverId: "usr_w_f", weaverNo: "ZJ26109", outcome: "blocked" as const, blockKind: "freight_over_limit" as const, reason: "运费 ¥7.50 超上限", suggestedFreightFen: 750, failedOrderIds: ["6948001"] },
                { weaverId: "usr_w_col", weaverNo: "ZJ26101", outcome: "awaiting_confirm" as const },
              ],
            };
          }
          if (step === 2) {
            return {
              driver: "ego_cdp" as const,
              dispatchedWeavers: 0,
              capturedWaybills: 0,
              blockedExceptions: 1,
              details: [
                { weaverId: "usr_w_f", weaverNo: "ZJ26109", outcome: "blocked" as const, blockKind: "freight_over_limit" as const, reason: "运费 ¥9.20 超上限", suggestedFreightFen: 920, failedOrderIds: ["6948002"] },
              ],
            };
          }
          return {
            driver: "ego_cdp" as const,
            dispatchedWeavers: 2,
            capturedWaybills: 2,
            blockedExceptions: 0,
            details: [
              { weaverId: "usr_w_f", weaverNo: "ZJ26109", outcome: "submitted" as const, trackingNos: ["YD1"] },
              { weaverId: "usr_w_col", weaverNo: "ZJ26101", outcome: "submitted" as const, trackingNos: ["YD2"] },
            ],
          };
        },
        async reconcileParcelsAndBills() {
          return { driver: "ego_cdp" as const, newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0 };
        },
      },
    },
    async ({ engine }) => {
      await engine.executeDispatchWave();
      const f1 = engine.getSnapshot().exceptions.find((e) => e.kind === "freight_over_limit");
      assert.equal(f1?.suggestedFreightFen, 750);
      assert.deepEqual(f1?.orderIds, ["6948001"]);

      nowMs += 60_000;
      step = 2;
      await engine.executeDispatchWave();
      const f2 = engine.getSnapshot().exceptions.find((e) => e.kind === "freight_over_limit");
      assert.equal(f2?.id, f1?.id);
      assert.equal(f2?.suggestedFreightFen, 920);
      assert.deepEqual(f2?.orderIds, ["6948002"]);
      assert.equal(f2?.createdAt, nowMs);

      await engine.reconcileParcelsAndBills();
      assert.equal(engine.getSnapshot().exceptions.filter((e) => e.kind === "awaiting_confirm").length, 1);

      step = 3;
      await engine.executeDispatchWave({ singleWeaverId: "usr_w_f" });
      assert.equal(engine.getSnapshot().exceptions.filter((e) => e.kind === "freight_over_limit").length, 0);
      assert.equal(engine.getSnapshot().exceptions.filter((e) => e.kind === "awaiting_confirm").length, 0);
    },
  );
});

test("W2C-18 (S8-5): resolveDispatchWalStuck clears dispatch slot failures & exhausted card and resumes daily dispatch", async () => {
  let walStuck = true;
  let dispatchCalls = 0;
  let nowMs = Date.parse("2026-12-11T07:35:00Z");

  await withEngine(
    {
      nowFn: () => nowMs,
      initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", autoReconcileDaily: false, dispatchTimeCst: "15:30" },
      cloud: makeMockCloud({ "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }) }),
      adapterOverrides: {
        async executeDispatchWave() {
          dispatchCalls++;
          if (walStuck) throw new DispatchWalStuckError([{ weaverId: "usr_w_wal", weaverNo: "ZJ26108", orderIds: ["6948001"] }]);
          return { driver: "ego_cdp" as const, dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
      },
    },
    async ({ engine }) => {
      await assert.rejects(() => engine.tickDailySchedule(nowMs), DispatchWalStuckError);
      nowMs += 5 * 60_000;
      await assert.rejects(() => engine.tickDailySchedule(nowMs), DispatchWalStuckError);
      nowMs += 15 * 60_000;
      await assert.rejects(() => engine.tickDailySchedule(nowMs), DispatchWalStuckError);
      assert.equal(dispatchCalls, 3);
      assert.ok(engine.getSnapshot().exceptions.some((e) => e.kind === "daily_slot_exhausted"));

      walStuck = false;
      engine.resolveDispatchWalStuck("usr_w_wal", true);
      assert.equal(engine.getSnapshot().exceptions.some((e) => e.kind === "daily_slot_exhausted"), false);

      await new Promise((r) => setTimeout(r, 30));
      assert.equal(dispatchCalls, 4);
    },
  );
});

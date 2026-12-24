import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { BrowserSession } from "../browserSession.ts";
import { runWorkstationSelfCheck } from "../selfCheck.ts";
import { TASK_POLICIES, WorkstationTaskQueue } from "../taskQueue.ts";
import { runDispatchWaveWriter } from "../writers/dispatchWriter.ts";
import {
  makeCaptureByRoute,
  makeDispatchGroup,
  makeDraftSpec,
  makeGoodSnap,
  makeMockCloud,
  makeTransport,
  withEngine,
  withTempDir,
  withWorkstationServer,
} from "./_helpers.ts";

function installMiniAdminDom() {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  const appRoot = { innerHTML: "", contains: () => false };
  const toastEl = { className: "", textContent: "", classList: { add() {}, remove() {}, toggle() {} } };
  const toastText = { textContent: "" };
  const byIdMap: Record<string, unknown> = { appRoot, toast: toastEl, toastText };
  (globalThis as Record<string, unknown>).document = {
    body: { classList: { toggle() {} } },
    activeElement: null,
    getElementById: (id: string) => byIdMap[id] ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  return {
    appRoot,
    toastText,
    restore() {
      (globalThis as Record<string, unknown>).document = prevDoc;
    },
  };
}

test("[PR-04 #12] wave-level confirm_once leaves collision_high_risk awaiting_confirm until single-weaver confirm", async () => {
  const groups = [
    makeDispatchGroup({
      weaverId: "usr_w_norm",
      weaverNo: "ZJ26401",
      orderIds: ["6948000000000401001"],
      riskLevel: "single",
    }),
    makeDispatchGroup({
      weaverId: "usr_w_col_all",
      weaverNo: "ZJ26402",
      orderIds: ["6948000000000402001", "6948000000000402002"],
      riskLevel: "collision_high_risk",
      packages: [
        { packageId: "pkg_c1", externalOrderIds: ["6948000000000402001"], skuSummary: "TZ-A-01x1", buyerCity: "浙江省杭州市" },
        { packageId: "pkg_c2", externalOrderIds: ["6948000000000402002"], skuSummary: "TZ-B-01x1", buyerCity: "浙江省杭州市" },
      ],
    }),
    makeDispatchGroup({
      weaverId: "usr_w_col_mix",
      weaverNo: "ZJ26403",
      orderIds: ["6948000000000403001", "6948000000000403002", "6948000000000403003"],
      riskLevel: "collision_high_risk",
      packages: [
        { packageId: "pkg_m1", externalOrderIds: ["6948000000000403001"], skuSummary: "TZ-A-01x1", buyerCity: "浙江省杭州市" },
        { packageId: "pkg_m2", externalOrderIds: ["6948000000000403002"], skuSummary: "TZ-B-01x1", buyerCity: "浙江省杭州市" },
        { packageId: "pkg_m3", externalOrderIds: ["6948000000000403003"], skuSummary: "TZ-C-01x1", buyerCity: "江苏省南京市" },
      ],
    }),
  ];

  const seen: Array<{ weaverId: string; mode: string; orderIds: string[] }> = [];
  const transport = makeTransport({
    capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } }, orders: { code: 0, data: [] }, parcels: { data: [] } }),
    async executeOnlinePostGroup({ input }) {
      seen.push({ weaverId: input.weaverId, mode: input.mode, orderIds: [...input.targetOrderIds] });
      const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递", {
        estimatedFreightFen: 420 * input.targetOrderIds.length,
      });
      if (input.mode === "full_auto") {
        return {
          ok: true,
          firstSnapshot: snap,
          secondSnapshot: snap,
          submitted: true,
          capturedTrackingNos: input.targetOrderIds.map((_, i) => `YD_${input.weaverNo}_${i + 1}`),
        };
      }
      return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, awaitingHumanConfirm: input.mode === "confirm_once", capturedTrackingNos: [] };
    },
  });
  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
    "admin.listDoudianDispatchQueue": () => ({ groups }),
    "admin.importDouyinLogistics": () => ({ pickupScheduledUpdated: 1 }),
  });

  await withTempDir("wxtz-pr04-12-", async (tmpDir) => {
    await withWorkstationServer(
      { dispatchCheckpointPath: path.join(tmpDir, "dispatch-wal.json"), transport, cloudClient: cloud, waybillRetryDelaysMs: [0], initialConfig: { autopilotEnabled: true, autopilotMode: "confirm_once", autoReconcileDaily: false } },
      async ({ ws, req }) => {
      // 1) Wave-level confirm (no singleWeaverId): normal weaver & clean order submit, colliding orders stay awaiting_confirm
      const waveResp = await req("/api/workstation/dispatch", { body: { mode: "confirm_once", humanConfirmed: true } });
      assert.equal(waveResp.status, 200);
      const waveJson = (await waveResp.json()) as {
        data: { dispatchedWeavers: number; awaitingConfirmWeaverIds?: string[]; details?: Array<{ weaverId: string; outcome: string; failedOrderIds?: string[] }> };
      };
      assert.deepEqual(seen, [
        { weaverId: "usr_w_norm", mode: "full_auto", orderIds: ["6948000000000401001"] },
        { weaverId: "usr_w_col_all", mode: "confirm_once", orderIds: ["6948000000000402001", "6948000000000402002"] },
        { weaverId: "usr_w_col_mix", mode: "full_auto", orderIds: ["6948000000000403003"] },
      ]);
      assert.equal(waveJson.data.dispatchedWeavers, 2);
      assert.deepEqual(waveJson.data.awaitingConfirmWeaverIds, ["usr_w_col_all", "usr_w_col_mix"]);
      const awaitingCards = ws.engine.getSnapshot().exceptions.filter((e) => e.kind === "awaiting_confirm");
      assert.deepEqual(awaitingCards.map((e) => e.weaverId).sort(), ["usr_w_col_all", "usr_w_col_mix"]);

      // 2) Single-weaver confirm for usr_w_col_all: now submits in full_auto and clears its awaiting_confirm card
      seen.length = 0;
      const singleResp = await req("/api/workstation/dispatch", {
        body: { singleWeaverId: "usr_w_col_all", mode: "confirm_once", humanConfirmed: true },
      });
      assert.equal(singleResp.status, 200);
      const singleJson = (await singleResp.json()) as { data: { dispatchedWeavers: number; awaitingConfirmWeaverIds?: string[] } };
      assert.deepEqual(seen, [
        { weaverId: "usr_w_col_all", mode: "full_auto", orderIds: ["6948000000000402001", "6948000000000402002"] },
      ]);
      assert.equal(singleJson.data.dispatchedWeavers, 1);
      assert.equal(singleJson.data.awaitingConfirmWeaverIds, undefined);
      assert.equal(
        ws.engine.getSnapshot().exceptions.some((e) => e.kind === "awaiting_confirm" && e.weaverId === "usr_w_col_all"),
        false,
      );
    },
    );
  });
});

test("[PR-04 #12] assist_fill locks backend & dispatchWriter against full_auto / humanConfirmed escalation, and Admin UI hides auto-submit", async () => {
  const seen: Array<{ weaverId: string; mode: string }> = [];
  const group = makeDispatchGroup({ weaverId: "usr_w_assist", weaverNo: "ZJ26405", orderIds: ["6948000000000405001"] });
  const transport = makeTransport({
    capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } }, orders: { code: 0, data: [] }, parcels: { data: [] } }),
    async executeOnlinePostGroup({ input }) {
      seen.push({ weaverId: input.weaverId, mode: input.mode });
      const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
      return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: input.mode === "full_auto", capturedTrackingNos: [] };
    },
  });
  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
    "admin.listDoudianDispatchQueue": () => ({ groups: [group] }),
  });

  // 1) Backend engine refuses escalating assist_fill to full_auto or confirm_once + humanConfirmed
  await withWorkstationServer(
    { transport, cloudClient: cloud, waybillRetryDelaysMs: [0], initialConfig: { autopilotEnabled: true, autopilotMode: "assist_fill", autoReconcileDaily: false } },
    async ({ req }) => {
      const r1 = await req("/api/workstation/dispatch", { body: { mode: "full_auto", humanConfirmed: true } });
      assert.equal(r1.status, 200);
      const j1 = (await r1.json()) as { data: { dispatchedWeavers: number; details?: Array<{ outcome: string }> } };
      assert.equal(j1.data.dispatchedWeavers, 0);
      assert.deepEqual(j1.data.details?.map((d) => d.outcome), ["assist_filled"]);

      const r2 = await req("/api/workstation/dispatch", {
        body: { singleWeaverId: "usr_w_assist", mode: "confirm_once", humanConfirmed: true },
      });
      assert.equal(r2.status, 200);
      const j2 = (await r2.json()) as { data: { dispatchedWeavers: number; details?: Array<{ outcome: string }> } };
      assert.equal(j2.data.dispatchedWeavers, 0);
      assert.deepEqual(seen, [
        { weaverId: "usr_w_assist", mode: "assist_fill" },
        { weaverId: "usr_w_assist", mode: "assist_fill" },
      ]);
    },
  );

  // 2) Direct dispatchWriter in assist_fill never submits even if humanConfirmed & collisionConfirmedWeaverId are passed
  seen.length = 0;
  const bs = new BrowserSession();
  const writerRes = await bs.runExclusive("dispatching", (lockToken) =>
    runDispatchWaveWriter(
      {
        transport,
        locators: loadEffectiveLocators(),
        lockToken,
        groups: [makeDispatchGroup({ weaverId: "usr_w_assist", weaverNo: "ZJ26405", riskLevel: "collision_high_risk" })],
        liveRefundedOrderIds: [],
        primaryCarrier: "韵达快递",
        fallbackCarrier: "中通快递",
        maxFreightFen: 600,
      },
      { mode: "assist_fill", humanConfirmed: true, singleWeaverId: "usr_w_assist", collisionConfirmedWeaverId: "usr_w_assist", interWeaverDelayMs: 0 },
    ),
  );
  assert.deepEqual(seen, [{ weaverId: "usr_w_assist", mode: "assist_fill" }]);
  assert.equal(writerRes.dispatchedWeavers, 0);

  // 3) Admin UI viewHelpers & workstationBridgeController block auto-submit in assist_fill
  const prevFetch = globalThis.fetch;
  const dom = installMiniAdminDom();
  const { STATE, resetSensitiveAdminState } = await import(new URL("../../../admin/src/f3b3Core.js", import.meta.url).href);
  const { renderWorkstationExceptionActions } = await import(new URL("../../../admin/src/views/viewHelpers.js", import.meta.url).href);
  const { handleConfirmReadyWave, handleWsConfirmWeaver } = await import(new URL("../../../admin/src/controllers/workstationBridgeController.js", import.meta.url).href);
  const wsCalls: string[] = [];
  try {
    STATE.wsOnline = true;
    STATE.mode = "assist";
    STATE.wsSnapshot = { running: false, config: { autopilotEnabled: true, autopilotMode: "assist_fill" }, exceptions: [] };
    globalThis.fetch = (async (u: unknown) => {
      wsCalls.push(String(u));
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
    }) as typeof fetch;

    const readyHtml = renderWorkstationExceptionActions({ id: "exc_ready_assist", kind: "dispatch_ready", title: "辅助预填已就绪" });
    assert.doesNotMatch(readyHtml, /data-confirm-ready-wave="1"/, "assist_fill must NOT render auto-submit confirm button");
    assert.match(readyHtml, /data-wave="dispatch_all"/);
    assert.match(readyHtml, /只填单预填/);

    const fakeBtn = { getAttribute: (k: string) => (k === "data-ws-exc-id" ? "exc_ready_assist" : "") } as unknown as HTMLElement;
    await handleConfirmReadyWave("1", fakeBtn);
    await handleWsConfirmWeaver("usr_w_assist", fakeBtn);
    assert.equal(wsCalls.length, 0, "assist_fill must block handleConfirmReadyWave and handleWsConfirmWeaver from calling /dispatch");
    assert.match(dom.toastText.textContent, /只填单/);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
    STATE.mode = "confirm";
  }
});

test("[PR-04 #16] full_auto marks daily slot done on first run when isolated awaiting_confirm or per-weaver blocked remains, without 3x reruns or false daily_slot_exhausted", async () => {
  let nowMs = Date.parse("2026-12-19T15:35:00+08:00");
  let dispatchRuns = 0;
  let simulateHaltedDay = true;
  const persistedSchedules: Array<{ lastDispatchDateKey?: string }> = [];

  await withEngine(
    {
      nowFn: () => nowMs,
      initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", autoReconcileDaily: false, dispatchTimeCst: "15:30" },
      cloud: makeMockCloud({ "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }) }),
      onDailySchedulePersist: (s) => { persistedSchedules.push({ ...s }); },
      adapterOverrides: {
        async executeDispatchWave() {
          dispatchRuns++;
          if (simulateHaltedDay) {
            return {
              driver: "ego_cdp" as const,
              dispatchedWeavers: 0,
              capturedWaybills: 0,
              blockedExceptions: 1,
              haltedEarly: true,
              details: [{ weaverId: "usr_w_halt", weaverNo: "ZJ26410", outcome: "blocked" as const, reason: "结果未确认" }],
            };
          }
          return {
            driver: "ego_cdp" as const,
            dispatchedWeavers: 2,
            capturedWaybills: 2,
            blockedExceptions: 1,
            awaitingConfirmWeaverId: "usr_w_col",
            awaitingConfirmWeaverIds: ["usr_w_col"],
            details: [
              { weaverId: "usr_w_ok1", weaverNo: "ZJ26411", outcome: "submitted" as const, trackingNos: ["YD411"] },
              { weaverId: "usr_w_ok2", weaverNo: "ZJ26412", outcome: "submitted" as const, trackingNos: ["YD412"] },
              { weaverId: "usr_w_col", weaverNo: "ZJ26413", outcome: "awaiting_confirm" as const, reason: "同城异款撞单待确认" },
              { weaverId: "usr_w_blk", weaverNo: "ZJ26414", outcome: "blocked" as const, reason: "织女地址尚未同步到抖店" },
            ],
          };
        },
      },
    },
    async ({ engine }) => {
      // Seed a real daily_slot_exhausted card via 3 haltedEarly runs on 2026-12-19
      await engine.tickDailySchedule(nowMs);
      nowMs += 6 * 60_000;
      await engine.tickDailySchedule(nowMs);
      nowMs += 16 * 60_000;
      await engine.tickDailySchedule(nowMs);
      assert.equal(engine.getSnapshot().exceptions.some((e) => e.kind === "daily_slot_exhausted"), true);

      // Next day (2026-12-20): wave completes without haltedEarly, with isolated awaiting_confirm + per-weaver blocked
      simulateHaltedDay = false;
      dispatchRuns = 0;
      nowMs = Date.parse("2026-12-20T15:35:00+08:00");
      const t1 = await engine.tickDailySchedule(nowMs);
      assert.equal(t1.triggered, "dispatch");
      assert.equal(dispatchRuns, 1);
      assert.equal(persistedSchedules.at(-1)?.lastDispatchDateKey, "2026-12-20");

      // Advance past retry backoffs — must NOT rerun 3x or emit daily_slot_exhausted
      nowMs += 6 * 60_000;
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "none");
      nowMs += 20 * 60_000;
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "none");
      assert.equal(dispatchRuns, 1, "full_auto must not rerun daily slot when only isolated awaiting_confirm/blocked remain");

      const exKinds = engine.getSnapshot().exceptions.map((e) => e.kind);
      assert.equal(exKinds.includes("daily_slot_exhausted"), false, "clean wave completion must clear stale daily_slot_exhausted card");
      assert.equal(exKinds.includes("awaiting_confirm"), true, "must retain per-weaver awaiting_confirm card");
      assert.equal(exKinds.includes("dispatch_blocked"), true, "must retain per-weaver dispatch_blocked card");
    },
  );
});

test("[PR-04 #24] Admin #btnWsResumeQueue recovers dead-letter queue, selfCheck hint matches, and server onIdle auto-heals residual paused_manual", async () => {
  // 1) Admin UI renders #btnWsResumeQueue and handleWsAction("resume-queue") calls POST /api/workstation/queue/resume { includeDeadLetter: true }
  const prevFetch = globalThis.fetch;
  const dom = installMiniAdminDom();
  const { STATE, resetSensitiveAdminState } = await import(new URL("../../../admin/src/f3b3Core.js", import.meta.url).href);
  const { renderWorkstationExceptionActions } = await import(new URL("../../../admin/src/views/viewHelpers.js", import.meta.url).href);
  const { handleWsAction } = await import(new URL("../../../admin/src/controllers/workstationBridgeController.js", import.meta.url).href);
  const wsCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.wsOnline = true;
    STATE.tab = "inbox";
    STATE.wsSnapshot = {
      running: false,
      config: { autopilotEnabled: true, autopilotMode: "confirm_once" },
      queue: { breakerState: "closed", counts: { queued: 0, running: 0, succeeded: 0, retrying: 0, paused_auth: 0, paused_captcha: 0, dead_letter: 1 }, tasks: [] },
      exceptions: [
        { id: "exc_wh_other", kind: "system_error", severity: "warn", title: "手机告警 Webhook 推送失败", detail: "网络超时" },
        { id: "exc_dlq_1", kind: "system_error", severity: "critical", title: "后台任务进入死信 (reconcile)", detail: "重试耗尽进入死信" },
      ],
    };

    const otherHtml = renderWorkstationExceptionActions(STATE.wsSnapshot.exceptions[0]);
    const actionHtml = renderWorkstationExceptionActions(STATE.wsSnapshot.exceptions[1]);
    assert.doesNotMatch(otherHtml, /id="btnWsResumeQueue"/, "non-primary system_error card must not duplicate #btnWsResumeQueue");
    assert.doesNotMatch(otherHtml, /data-ws-action="resume-queue"[^>]*data-ws-exc-id="exc_wh_other"/, "non-queue system_error card must not dismiss itself on resume-queue");
    assert.match(otherHtml, /data-ws-action="resume-queue"/);
    assert.match(actionHtml, /id="btnWsResumeQueue"/);
    assert.match(actionHtml, /data-ws-action="resume-queue"/);
    assert.match(actionHtml, /data-ws-exc-id="exc_dlq_1"/);
    assert.match(actionHtml, /恢复队列 \/ 重试失败任务/);

    globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
      const url = new URL(String(u));
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      wsCalls.push({ path: url.pathname, body });
      if (url.pathname === "/api/workstation/queue/resume") {
        return new Response(JSON.stringify({ ok: true, data: { resumedCount: 1, breakerState: "closed", queue: { breakerState: "closed", counts: { dead_letter: 0, queued: 1 } } } }), { status: 200 });
      }
      if (url.pathname === "/api/workstation/resolve-exception") {
        return new Response(JSON.stringify({ ok: true, data: { running: false, exceptions: [], queue: { breakerState: "closed", counts: { dead_letter: 0 } } } }), { status: 200 });
      }
      if (url.pathname === "/api/workstation/status") {
        return new Response(JSON.stringify({ ok: true, data: { running: false, config: { autopilotEnabled: true }, exceptions: [], queue: { breakerState: "closed", counts: { dead_letter: 0 } } } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
    }) as typeof fetch;

    const fakeBtn = { getAttribute: (k: string) => (k === "data-ws-exc-id" ? "exc_dlq_1" : "") } as unknown as HTMLElement;
    await handleWsAction("resume-queue", fakeBtn);
    assert.deepEqual(wsCalls[0], { path: "/api/workstation/queue/resume", body: { includeDeadLetter: true } });
    assert.ok(wsCalls.some((c) => c.path === "/api/workstation/resolve-exception" && c.body.id === "exc_dlq_1"));
    assert.equal(STATE.wsSnapshot?.exceptions?.length ?? 0, 0);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
  }

  // 2) selfCheck workstation_queue hint directs user to the new resume-queue button
  const scReport = await runWorkstationSelfCheck({
    mode: "light",
    channelDriver: "doudian_openapi",
    usesBrowserForDispatch: false,
    hasCloudToken: false,
    egoDriver: {} as never,
    syncCloudSettings: async () => ({ drifted: false, synced: false }),
    queueSnapshot: {
      breakerState: "paused_manual",
      counts: { queued: 0, running: 0, succeeded: 0, retrying: 0, paused_auth: 0, paused_captcha: 0, dead_letter: 1 },
      tasks: [],
    },
    activeCriticalExceptionCount: 0,
  });
  const qItem = scReport.items.find((i) => i.id === "workstation_queue");
  assert.equal(qItem?.status, "warn");
  assert.match(qItem?.hint ?? "", /恢复队列 \/ 重试失败任务/);

  // 3) Server onIdle auto-heals non-manual residual paused_manual when autopilotEnabled=true (without touching dead_letter),
  //    while explicit POST /api/workstation/queue/resume { includeDeadLetter: true } recovers dead_letter.
  let failOnce = true;
  await withWorkstationServer(
    {
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({ parcels: { data: { list: [] } }, bills: { code: 0, data: { list: [] } } }),
      }),
      cloudClient: makeMockCloud({}),
      initialConfig: { autopilotEnabled: true, autoReconcileDaily: false },
    },
    async ({ ws, req }) => {
      // Seed a residual paused_manual breaker WITHOUT manualStopped (e.g. non-manual abort) + a queued task
      ws.taskQueue.pause("paused_manual");
      ws.taskQueue.enqueue({ kind: "reconcile", idempotencyKey: "idle_heal_1", payload: {} });
      assert.equal(ws.taskQueue.getSnapshot().breakerState, "paused_manual");
      assert.equal(ws.engine.isManuallyStopped(), false);

      // Completing a normal operation triggers onIdle -> auto-heals paused_manual and drains idle_heal_1
      await ws.engine.reconcileParcelsAndBills();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(ws.taskQueue.getSnapshot().breakerState, "closed", "onIdle must auto-heal non-manual paused_manual when autopilotEnabled");
      assert.equal(ws.taskQueue.getSnapshot().counts.succeeded, 1);

      // Enqueue a non-retryable task that fails into dead_letter, then recover via POST /api/workstation/queue/resume { includeDeadLetter: true }
      const origCreate = ws.engine.createProductFromTemplate.bind(ws.engine);
      ws.engine.createProductFromTemplate = async (spec) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("BIZ_VALIDATION: transient template glitch");
        }
        return origCreate(spec);
      };

      const enq = await req("/api/workstation/queue/enqueue", {
        body: {
          kind: "create_product",
          idempotencyKey: "dlq_recover_1",
          awaitDrain: true,
          payload: {
            spec: makeDraftSpec("TZ-DLQ-01"),
          },
        },
      });
      assert.equal(enq.status, 200);
      assert.equal(ws.taskQueue.getSnapshot().counts.dead_letter, 1);

      const resResp = await req("/api/workstation/queue/resume", {
        body: { includeDeadLetter: true, awaitDrain: true },
      });
      assert.equal(resResp.status, 200);
      const resJson = (await resResp.json()) as { data: { resumedCount: number; queue: { counts: { dead_letter: number; succeeded: number } } } };
      assert.equal(resJson.data.resumedCount, 1);
      assert.equal(resJson.data.queue.counts.dead_letter, 0);
      assert.equal(resJson.data.queue.counts.succeeded, 2);
    },
  );
});

test("[PR-04 #12] taskQueue TTL expiry strips collisionConfirmedWeaverId both with and without humanConfirmed", async () => {
  const ttlMs = TASK_POLICIES.dispatch.confirmationTtlMs;
  let now = 1_764_200_000_000;
  const executedPayloads: Array<Record<string, unknown>> = [];
  const queue = new WorkstationTaskQueue({
    queuePath: null,
    nowFn: () => now,
    executor: async (task) => {
      executedPayloads.push({ ...task.payload });
      return { ok: true };
    },
  });
  try {
    queue.enqueue({
      kind: "dispatch",
      idempotencyKey: "ttl-col-with-hc",
      payload: { singleWeaverId: "usr_w1", mode: "confirm_once", humanConfirmed: true, collisionConfirmedWeaverId: "usr_w1" },
    });
    queue.enqueue({
      kind: "dispatch",
      idempotencyKey: "ttl-col-only",
      payload: { singleWeaverId: "usr_w2", mode: "full_auto", collisionConfirmedWeaverId: "usr_w2" },
    });

    now += ttlMs + 1_000;
    await queue.drain();

    assert.equal(executedPayloads.length, 2);
    for (const p of executedPayloads) {
      assert.equal(p.humanConfirmed, false);
      assert.equal(p.expiredHumanConfirmation, true);
      assert.equal("collisionConfirmedWeaverId" in p, false);
    }
  } finally {
    queue.dispose();
  }
});

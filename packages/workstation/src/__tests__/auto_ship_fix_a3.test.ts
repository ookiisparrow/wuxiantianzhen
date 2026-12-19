import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { DoudianDeltaProbeSnapshot, DoudianExportReportKind, FrontierPushEvent } from "@wxtz/shared";
import { WorkstationAlertNotifier } from "../alertNotifier.ts";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { acquireWorkstationInstanceLock, resolveWorkstationStatePath } from "../server.ts";
import { DispatchWalStuckError, loadDispatchCheckpoints, loadWorkstationState, saveDispatchCheckpoints, saveWorkstationState } from "../stateStore.ts";
import { WorkstationTaskQueue } from "../taskQueue.ts";
import { runWeaverAddressSyncWriter } from "../writers/addressPrefillWriter.ts";
import {
  makeCaptureByRoute,
  makeDeltaProbe,
  makeMockAdapter,
  makeMockCloud,
  makeTransport,
  withEngine,
  withTempDir,
  withTestBrowserLock,
  withWorkstationServer,
} from "./_helpers.ts";

const WORKSTATION_SERVER_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../server.ts");

function makeSpyNotifier(nowFn = Date.now) {
  const sent: Array<{ kind: string; severity: string; title: string; message: string }> = [];
  const notifier = new WorkstationAlertNotifier({
    nowFn,
    cooldownMs: 0,
    isSimOnly: () => false,
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const rawText = JSON.stringify(body);
      // Extract title/message from custom or formatted payload; we also spy via send() wrapper below.
      void rawText;
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
  });
  const origSend = notifier.send.bind(notifier);
  notifier.send = async (opts) => {
    sent.push({ kind: opts.kind, severity: opts.severity, title: opts.title, message: opts.message });
    return origSend(opts);
  };
  return { notifier, sent };
}

test("[A3-1 & A3-2] P0-03/P0-12 executeDispatchWave emits per-weaver awaiting_confirm, freight_over_limit, dispatch_blocked, unresolved waybill, and DispatchWalStuckError cards/alerts", async () => {
  const { notifier, sent } = makeSpyNotifier();
  let mode: "wave" | "wal_stuck" = "wave";

  await withEngine(
    {
      alertNotifier: notifier,
      initialConfig: { alertWebhookUrl: "https://hook.example.com/alert", alertWebhookEnabled: true },
      adapterOverrides: {
        async executeDispatchWave() {
          if (mode === "wal_stuck") {
            throw new DispatchWalStuckError([
              { weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948000000000000001", "6948000000000000002"] },
              { weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: ["6948000000000000003"] },
            ]);
          }
          return {
            driver: "ego_cdp" as const,
            dispatchedWeavers: 1,
            capturedWaybills: 1,
            blockedExceptions: 2,
            awaitingConfirmWeaverId: "usr_a1",
            awaitingConfirmWeaverIds: ["usr_a1", "usr_a2"],
            unresolvedWaybillOrderIds: ["6948000000000000099"],
            details: [
              { weaverId: "usr_a1", weaverNo: "ZJ26201", outcome: "awaiting_confirm" },
              { weaverId: "usr_a2", weaverNo: "ZJ26202", outcome: "awaiting_confirm" },
              {
                weaverId: "usr_f1",
                weaverNo: "ZJ26301",
                outcome: "blocked",
                blockKind: "freight_over_limit",
                suggestedFreightFen: 1200,
                failedOrderIds: ["6948000000000000011"],
                reason: "单包运费 ¥12.00 超过上限 ¥6.00",
              },
              {
                weaverId: "usr_b1",
                weaverNo: "ZJ26401",
                outcome: "blocked",
                failedOrderIds: ["6948000000000000022"],
                reason: "检测到订单已退单",
              },
            ],
          };
        },
      },
    },
    async ({ engine }) => {
      await engine.executeDispatchWave({ mode: "confirm_once" });
      const cards = engine.getSnapshot().exceptions;

      const awaitCards = cards.filter((c) => c.kind === "awaiting_confirm");
      assert.equal(awaitCards.length, 2, "must emit one awaiting_confirm card per weaver without deduping");
      assert.ok(awaitCards.some((c) => c.weaverId === "usr_a1" && c.weaverNo === "ZJ26201" && c.title.includes("ZJ26201")));
      assert.ok(awaitCards.some((c) => c.weaverId === "usr_a2" && c.weaverNo === "ZJ26202" && c.title.includes("ZJ26202")));
      assert.ok(awaitCards.every((c) => c.detail.includes("请在总控台点「确认发出」后自动发件并回传运单")));

      const freightCard = cards.find((c) => c.kind === "freight_over_limit");
      assert.ok(freightCard);
      assert.equal(freightCard.weaverId, "usr_f1");
      assert.equal(freightCard.weaverNo, "ZJ26301");
      assert.equal(freightCard.suggestedFreightFen, 1200);
      assert.deepEqual(freightCard.orderIds, ["6948000000000000011"]);

      const blockedCard = cards.find((c) => c.kind === "dispatch_blocked" && c.weaverId === "usr_b1");
      assert.ok(blockedCard);
      assert.equal(blockedCard.weaverNo, "ZJ26401");
      assert.deepEqual(blockedCard.orderIds, ["6948000000000000022"]);

      const unresolvedCard = cards.find((c) => c.kind === "dispatch_blocked" && c.title.includes("部分已发订单未回传运单，请点对账"));
      assert.ok(unresolvedCard);
      assert.deepEqual(unresolvedCard.orderIds, ["6948000000000000099"]);
      assert.ok(unresolvedCard.evidenceCopy?.includes("6948000000000000099"));

      assert.ok(sent.some((a) => a.kind === "awaiting_confirm" && a.severity === "warn"));
      assert.ok(sent.some((a) => a.kind === "waybill_unresolved" && a.severity === "warn"));

      mode = "wal_stuck";
      await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), DispatchWalStuckError);
      const walCards = engine.getSnapshot().exceptions.filter((c) => c.kind === "dispatch_wal_stuck");
      assert.equal(walCards.length, 2);
      assert.ok(walCards.every((c) => c.severity === "critical"));
      assert.ok(walCards.some((c) => c.weaverId === "usr_w1" && c.weaverNo === "ZJ26101" && c.orderIds?.length === 2 && Boolean(c.evidenceCopy)));
      assert.ok(walCards.some((c) => c.weaverId === "usr_w2" && c.weaverNo === "ZJ26102" && c.orderIds?.length === 1 && Boolean(c.evidenceCopy)));
      assert.ok(sent.some((a) => a.kind === "dispatch_wal_stuck" && a.severity === "critical"));
    },
  );
});

test("[A3-2b & A3-3 & MUST-4] P0-03/P0-12 tickDailySchedule completes on per-weaver blocks, retries only on haltedEarly/unresolved/abort, exhausts after 3 failures, probes risk every 15m, and recovers on clearRiskPause", async (t) => {
  const { notifier, sent } = makeSpyNotifier();
  const persistedSchedules: Array<Record<string, string | undefined>> = [];
  let scenario: "per_weaver_blocked" | "halted_early" | "unresolved" | "abort" | "clean" = "per_weaver_blocked";
  let nowMs = Date.parse("2026-12-10T15:31:00+08:00");
  let waveRuns = 0;
  let engineRef!: WorkstationAutopilotEngine;

  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
  });

  await withEngine(
    {
      cloud,
      alertNotifier: notifier,
      nowFn: () => nowMs,
      initialConfig: {
        autopilotEnabled: true,
        autopilotMode: "full_auto",
        autoReconcileDaily: false,
        alertWebhookUrl: "https://hook.example.com/alert",
        alertWebhookEnabled: true,
      },
      onDailySchedulePersist: (s) => persistedSchedules.push({ ...s }),
      adapterOverrides: {
        async executeDispatchWave() {
          waveRuns++;
          if (scenario === "per_weaver_blocked") {
            return {
              driver: "ego_cdp" as const,
              dispatchedWeavers: 3,
              capturedWaybills: 3,
              blockedExceptions: 1,
              details: [{ weaverId: "usr_nosync", weaverNo: "ZJ99", outcome: "blocked" as const, reason: "织女地址尚未同步到抖店" }],
            };
          }
          if (scenario === "halted_early") {
            return { driver: "ego_cdp" as const, dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 1, haltedEarly: true, details: [{ weaverId: "usr_w1", weaverNo: "ZJ26101", outcome: "blocked" as const, reason: "结果未确认" }] };
          }
          if (scenario === "unresolved") {
            return { driver: "ego_cdp" as const, dispatchedWeavers: 1, capturedWaybills: 0, blockedExceptions: 0, unresolvedWaybillOrderIds: ["6948000000000000088"], details: [] };
          }
          if (scenario === "abort") {
            engineRef.stop();
            return { driver: "ego_cdp" as const, dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 0, details: [] };
          }
          return { driver: "ego_cdp" as const, dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
      },
    },
    async ({ engine }) => {
      engineRef = engine;
      // 0) MUST-4: persistent per-weaver blockedReason (no haltedEarly) runs ONCE, marks 2026-12-10 done, no daily_slot_exhausted alert
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
      assert.equal(waveRuns, 1);
      assert.equal(persistedSchedules.at(-1)?.lastDispatchDateKey, "2026-12-10");
      nowMs += 10 * 60_000;
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "none");
      assert.equal(waveRuns, 1);
      assert.equal(sent.filter((a) => a.kind === "daily_slot_exhausted").length, 0);

      // Next day (2026-12-11): haltedEarly retries 3 times then emits daily_slot_exhausted
      persistedSchedules.length = 0;
      nowMs = Date.parse("2026-12-11T15:31:00+08:00");
      scenario = "halted_early";
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
      assert.equal(persistedSchedules.length, 0);
      assert.equal((await engine.tickDailySchedule(nowMs + 60_000)).triggered, "none", "must respect 5m backoff");

      // 2) haltedEarly -> 2nd failure (backs off 15m)
      nowMs += 5 * 60_000 + 1000;
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
      assert.equal(persistedSchedules.length, 0);

      // 3) unresolved -> 3rd failure -> exhausts and emits daily_slot_exhausted critical card + alert!
      nowMs += 15 * 60_000 + 1000;
      scenario = "unresolved";
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
      assert.equal(persistedSchedules.length, 0);
      assert.ok(engine.getSnapshot().exceptions.some((c) => c.kind === "daily_slot_exhausted" && c.severity === "critical"));
      assert.equal(sent.filter((a) => a.kind === "daily_slot_exhausted" && a.severity === "critical").length, 1);

      // Exhausted for rest of 2026-12-11
      nowMs += 31 * 60_000;
      scenario = "clean";
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "none");

      // Next day (2026-12-12): abort via stop() mid-wave does NOT mark success
      nowMs = Date.parse("2026-12-12T15:31:00+08:00");
      scenario = "abort";
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
      assert.equal(persistedSchedules.length, 0);

      // Re-enable autopilot after stop(), then run clean dispatch -> persists 2026-12-12
      engine.updateConfig({ autopilotEnabled: true });
      nowMs += 5 * 60_000 + 1000;
      scenario = "clean";
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
      assert.equal(persistedSchedules.length, 1);
      assert.equal(persistedSchedules[0]?.lastDispatchDateKey, "2026-12-12");
    },
  );

  // 4) Risk recovery probe: 5 failures emit risk_probe_exhausted ONCE and continue at 15m intervals; clearRiskPause kicks tickDailySchedule
  const scheduledDelays: number[] = [];
  const timerCallbacks: Array<() => void> = [];
  t.mock.method(globalThis, "setTimeout", ((fn: (...args: unknown[]) => void, delay?: number) => {
    scheduledDelays.push(Number(delay ?? 0));
    timerCallbacks.push(() => fn());
    return { unref() {} } as unknown as NodeJS.Timeout;
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", (() => {}) as typeof clearTimeout);

  let probeOk = false;
  let dailyReconcileRuns = 0;
  const riskNotifier = makeSpyNotifier();
  const riskNow = Date.parse("2026-12-11T10:00:00+08:00");
  await withEngine(
    {
      cloud,
      alertNotifier: riskNotifier.notifier,
      nowFn: () => riskNow,
      initialConfig: {
        autopilotEnabled: true,
        autoReconcileDaily: true,
        autoResumeAfterVerify: true,
        alertWebhookUrl: "https://hook.example.com/alert",
        alertWebhookEnabled: true,
      },
      transport: makeTransport({
        async runDeltaProbe() {
          return makeDeltaProbe({ ok: probeOk, captchaDetected: !probeOk });
        },
      }),
      adapterOverrides: {
        async reconcileParcelsAndBills() {
          dailyReconcileRuns++;
          return { driver: "ego_cdp" as const, newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 };
        },
      },
    },
    async ({ engine }) => {
      await assert.rejects(() => engine.runDeltaProbe().then(() => { throw new Error("CAPTCHA_REQUIRED"); }), /CAPTCHA_REQUIRED/);
      // runDeltaProbe tripped riskPaused and scheduled probe #1 (60_000)
      assert.ok(engine.getSnapshot().riskPaused);
      assert.equal(scheduledDelays.at(-1), 60_000);

      for (let i = 0; i < 6; i++) {
        const cb = timerCallbacks.pop()!;
        cb();
        await new Promise((r) => setImmediate(r));
      }

      // After 5th failure, risk_probe_exhausted alert fired ONCE and 6th/7th probes scheduled at 15m (900_000)
      assert.equal(riskNotifier.sent.filter((a) => a.kind === "risk_probe_exhausted" && a.severity === "critical").length, 1);
      assert.equal(scheduledDelays[5], 15 * 60_000);
      assert.equal(scheduledDelays[6], 15 * 60_000);

      // clearRiskPause triggers missed daily reconcile slot
      t.mock.restoreAll();
      probeOk = true;
      engine.clearRiskPause("manual_resume");
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(dailyReconcileRuns, 1, "clearRiskPause must trigger tickDailySchedule when idle");
    },
  );
});

test("[A3-4] P0-07 isolates lastSyncedDeltaProbe from initialDeltaProbe, failed pulls, runDeltaProbe, and probeRiskRecovery", async () => {
  const priorProbe = makeDeltaProbe({ ok: true, stockUpOrders: 0, aftersaleWaitAuditCount: 0, aftersalePlatformAutoCount: 2, aftersaleAggregateTotal: 2, aftersaleListTotal: 2, latestAftersaleId: "AS_1" });
  const persistedProbes: DoudianDeltaProbeSnapshot[] = [];
  let pullPassiveCalls = 0;
  let commitShouldFail = true;
  let probeReturn = { ...priorProbe };

  const cloud = makeMockCloud({
    "admin.commitDouyinCsv": () => {
      if (commitShouldFail) throw new Error("cloud DB write timeout");
      return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0, cancelPickupPendingPackageIds: [] };
    },
  });

  await withEngine(
    {
      cloud,
      initialDeltaProbe: priorProbe,
      onDeltaProbePersist: (s) => persistedProbes.push(s),
      initialConfig: { enableAutoStockCruise: false, autoCancelUnpickedRefunds: false },
      transport: makeTransport({
        async runDeltaProbe() {
          return { ...probeReturn, checkedAt: Date.now() };
        },
        async capturePassiveJson(p) {
          pullPassiveCalls++;
          return makeCaptureByRoute({ orders: { total: 0, data: [] }, aftersales: { total: 0, data: { items: [] } }, extra: { pagesCaptured: 1 } })(p);
        },
      }),
    },
    async ({ engine }) => {
      // 1) initialDeltaProbe does NOT populate lastSyncedDeltaProbe, and failed commit does NOT update lastSyncedDeltaProbe or persist
      await assert.rejects(() => engine.runOrdersAndStockCruise({ pullOnly: true }), /cloud DB write timeout/);
      assert.ok(pullPassiveCalls > 0, "must NOT short-circuit from initialDeltaProbe alone");
      assert.equal(persistedProbes.length, 0, "failed pull must NOT overwrite persisted initialDeltaProbe");

      // 2) Next pull STILL does not short-circuit because previous pull failed; now commit succeeds -> sets lastSyncedDeltaProbe
      const callsBeforeSuccess = pullPassiveCalls;
      commitShouldFail = false;
      const okPull = await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.ok(pullPassiveCalls > callsBeforeSuccess);
      assert.equal(okPull.orders.captureMetrics?.deltaProbeShortCircuited, undefined);
      assert.equal(persistedProbes.length, 1);

      // 3) runDeltaProbe / probeRiskRecovery changes display lastDeltaProbe (e.g. sees AS_2 during pause) WITHOUT polluting lastSyncedDeltaProbe
      probeReturn = { ...priorProbe, aftersaleListTotal: 3, latestAftersaleId: "AS_2" };
      await engine.runDeltaProbe();
      assert.equal(engine.getSnapshot().lastDeltaProbe?.latestAftersaleId, "AS_2");
      assert.equal(persistedProbes.length, 2);

      // Next pull compares against lastSyncedDeltaProbe (AS_1), NOT AS_2, so it MUST capture instead of short-circuiting!
      const callsBeforeAfterProbe = pullPassiveCalls;
      const pullAfter = await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.ok(pullPassiveCalls > callsBeforeAfterProbe, "runDeltaProbe must NOT pollute lastSyncedDeltaProbe");
      assert.equal(pullAfter.orders.captureMetrics?.deltaProbeShortCircuited, undefined);

      // 4) Immediate repeat with unchanged probe short-circuits cleanly
      const callsBeforeShortCircuit = pullPassiveCalls;
      const skipped = await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.equal(pullPassiveCalls, callsBeforeShortCircuit);
      assert.equal(skipped.orders.captureMetrics?.deltaProbeShortCircuited, true);
    },
  );
});

test("[A3-5] P0-09 scheduled_csv persists pendingExportTasks, resumes on export_ready, computes highRiskMakingRefunds, and fails closed on export/scan errors", async () => {
  await withTempDir("wxtz-a3-csv-", async (hotDir) => {
    const statePath = path.join(hotDir, "state.json");
    saveWorkstationState(statePath, {
      pendingExportTasks: { orders: "task_ord_9", invalid_kind: "bad" } as Partial<Record<DoudianExportReportKind, string>>,
    });
    const loadedState = loadWorkstationState(statePath);
    assert.deepEqual(loadedState.pendingExportTasks, { orders: "task_ord_9" });

    let nowMs = 1_764_200_000_000;
    const { notifier, sent } = makeSpyNotifier(() => nowMs);
    let orderCallCount = 0;
    let exportMode: "queued_then_resume" | "fail_export" = "queued_then_resume";
    const resumedOrderTaskIds: Array<string | undefined> = [];
    const persistedTasks: Array<Partial<Record<DoudianExportReportKind, string>>> = [];
    let frontierEvents: FrontierPushEvent[] = [];

    const cloud = makeMockCloud({
      "admin.commitDouyinCsv": () => ({ createdPackages: 1, mergedOrders: 0, cancelledPreMake: 0, cancelPickupPendingPackageIds: [] }),
      "admin.batchLookupOrderFulfillmentCards": () => ({
        cards: {
          "6994000000000000002": {
            found: true,
            externalOrderId: "6994000000000000002",
            packageId: "pkg_making_2",
            packageState: "making",
            isMakingOrPast: true,
            weaverNo: "ZJ26108",
          },
        },
      }),
    });

    await withEngine(
      {
        cloud,
        alertNotifier: notifier,
        nowFn: () => nowMs,
        defaultHotFolderDir: hotDir,
        onPendingExportTasksPersist: (next) => persistedTasks.push({ ...next }),
        initialConfig: {
          syncMode: "scheduled_csv",
          csvHotFolderDir: hotDir,
          enableAutoStockCruise: false,
          autoCancelUnpickedRefunds: false,
          enableFrontierPush: true,
          alertWebhookUrl: "https://hook.example.com/alert",
          alertWebhookEnabled: true,
        },
        transport: makeTransport({
          async drainFrontierEvents() {
            const evs = [...frontierEvents];
            frontierEvents = [];
            return { installed: true, wsReadyState: 1, events: evs };
          },
          async triggerExportReport({ reportKind, saveDir, resumeTaskId }) {
            fs.mkdirSync(saveDir, { recursive: true });
            if (exportMode === "fail_export") {
              return { ok: false, reportKind, status: "failed", reason: "抖店导出中心返回错误" };
            }
            if (reportKind === "orders") {
              orderCallCount++;
              resumedOrderTaskIds.push(resumeTaskId);
              if (orderCallCount === 1) {
                return { ok: true, reportKind, status: "queued", taskId: "task_ord_101", reason: "排队中" };
              }
              const p = path.join(saveDir, "orders.csv");
              fs.writeFileSync(
                p,
                "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n6994000000000000001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1234\r\n",
                "utf8",
              );
              return { ok: true, reportKind, status: "downloaded", taskId: resumeTaskId ?? "task_ord_101", fileName: "orders.csv", savedPath: p };
            }
            if (reportKind === "aftersales") {
              const p = path.join(saveDir, "aftersales.csv");
              fs.writeFileSync(
                p,
                "\uFEFF子订单编号,售后状态,售后原因\r\n6994000000000000002,待商家同意退款,不想要了\r\n",
                "utf8",
              );
              return { ok: true, reportKind, status: "downloaded", taskId: "task_aft_101", fileName: "aftersales.csv", savedPath: p };
            }
            return { ok: false, reportKind, status: "failed" };
          },
        }),
      },
      async ({ engine }) => {
        // 1) orders queued + aftersales downloaded -> does NOT ingest unpaired files yet; persists pendingExportTasks.orders
        const first = await engine.runOrdersAndStockCruise({ pullOnly: true });
        assert.equal(first.orders.ordersCount, 0);
        assert.equal(persistedTasks.at(-1)?.orders, "task_ord_101");
        assert.equal(fs.existsSync(path.join(hotDir, "aftersales.csv")), true, "aftersales.csv must stay in hotDir until paired");

        // 2) Frontier export_ready resumes pendingExportTasks.orders even within cooldown, downloads & pairs, and detects making refund!
        nowMs += 5_000;
        frontierEvents = [{ id: "ev_exp_1", kind: "export_ready", summary: "订单报表已完成", ts: nowMs }];
        await engine.pollFrontierPush();
        await new Promise((r) => setTimeout(r, 40));

        assert.deepEqual(resumedOrderTaskIds, [undefined, "task_ord_101"]);
        assert.equal(persistedTasks.at(-1)?.orders, undefined, "pendingExportTasks.orders must clear after download");
        assert.equal(engine.getSnapshot().lastHotFolderScan?.committedOrders, 1);
        assert.equal(engine.getSnapshot().lastHotFolderScan?.committedRefunds, 1);

        // 3) Re-run scheduled_csv with already-downloaded orders + making refund -> populates highRiskMakingRefunds & cards
        await fs.promises.writeFile(
          path.join(hotDir, "orders2.csv"),
          "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n6994000000000000003,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1234\r\n",
          "utf8",
        );
        await fs.promises.writeFile(
          path.join(hotDir, "aftersales2.csv"),
          "\uFEFF子订单编号,售后状态,售后原因\r\n6994000000000000002,待商家同意退款,尺码不合适\r\n",
          "utf8",
        );
        const pullWithHighRisk = await engine.runOrdersAndStockCruise({ pullOnly: true });
        assert.deepEqual(pullWithHighRisk.orders.highRiskMakingRefunds, ["6994000000000000002"]);
        assert.equal(pullWithHighRisk.orders.highRiskMakingRefundCards?.["6994000000000000002"]?.weaverNo, "ZJ26108");
        assert.ok(engine.getSnapshot().exceptions.some((c) => c.kind === "making_refund_alert" && c.externalOrderId === "6994000000000000002"));

        // 4) Export failed -> fail-closed + critical csv_ingest_failed alert
        nowMs += 10 * 60_000;
        exportMode = "fail_export";
        await assert.rejects(() => engine.runOrdersAndStockCruise({ pullOnly: true }), /导出失败/);
        assert.ok(sent.some((a) => a.kind === "csv_ingest_failed" && a.severity === "critical"));

        // 5) Bad CSV in hot folder -> scan.errors > 0 -> fail-closed + critical csv_ingest_failed alert
        fs.writeFileSync(path.join(hotDir, "corrupt.csv"), "bad,header,without,required,columns\r\n1,2,3,4,5\r\n", "utf8");
        await assert.rejects(() => engine.runOrdersAndStockCruise({ pullOnly: true }), /解析或入库失败/);
        assert.equal(sent.filter((a) => a.kind === "csv_ingest_failed" && a.severity === "critical").length >= 2, true);
      },
    );
  });
});

test("[A3-6] P1-09 retries expired cancel cooldown past deltaProbeShortCircuited & sets lastOverflowAt on truncated pull in syncMode=auto", async () => {
  let nowMs = 1_764_200_000_000;
  const { notifier, sent } = makeSpyNotifier(() => nowMs);
  let shortCircuit = false;
  let cancelOutcome: "cancel_failed" | "cancelled" = "cancel_failed";
  let cancelCalls = 0;
  let overviewCalls = 0;
  let shouldThrowTruncated = false;

  const cloud = makeMockCloud({
    "admin.overview": () => {
      overviewCalls++;
      return { aftersaleCases: cancelOutcome === "cancelled" && cancelCalls > 1 ? [] : [{ packageId: "pkg_c1", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["6948000000000000501"], weaverNo: "ZJ26108" }] };
    },
    "admin.confirmDouyinPickupCancelled": () => ({ ok: true }),
  });

  await withEngine(
    {
      cloud,
      alertNotifier: notifier,
      nowFn: () => nowMs,
      initialConfig: {
        syncMode: "auto",
        enableAutoStockCruise: false,
        autoCancelUnpickedRefunds: true,
        alertWebhookUrl: "https://hook.example.com/alert",
        alertWebhookEnabled: true,
      },
      transport: makeTransport({
        async cancelOnlinePostPickup() {
          cancelCalls++;
          return { outcome: cancelOutcome, detail: cancelOutcome === "cancelled" ? "ok" : "页面繁忙" };
        },
      }),
      adapterOverrides: {
        async pullOrdersAndAftersales() {
          if (shouldThrowTruncated) throw new Error("抓单分页采集不完整（truncated）");
          return {
            driver: "ego_cdp" as const,
            ordersCount: 0,
            aftersalesCount: 0,
            skippedClosedAftersales: 0,
            highRiskMakingRefunds: [],
            captureMetrics: { deltaProbeShortCircuited: shortCircuit },
            committedSummary: { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0, cancelPickupPendingPackageIds: shortCircuit ? undefined : ["pkg_c1"] },
          };
        },
      },
    },
    async ({ engine }) => {
      // 1) Initial cancel fails -> enters 30m cooldown & hasPendingAutoCancelRetry = true
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.equal(cancelCalls, 1);
      assert.equal(overviewCalls, 1);

      // 2) Within 30m cooldown + deltaProbeShortCircuited -> does NOT call overview
      nowMs += 10 * 60_000;
      shortCircuit = true;
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.equal(overviewCalls, 1);
      assert.equal(cancelCalls, 1);

      // 3) Past 30m cooldown + deltaProbeShortCircuited -> bypasses short-circuit and retries!
      nowMs += 25 * 60_000;
      cancelOutcome = "cancelled";
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.equal(overviewCalls, 2);
      assert.equal(cancelCalls, 2);

      // 4) Subsequent short-circuited tick no longer bypasses once retry succeeded
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.equal(overviewCalls, 2);

      // 5) syncMode="auto" truncated error -> sets lastOverflowAt + alerts overflow_csv + switches next run to scheduled_csv
      shortCircuit = false;
      shouldThrowTruncated = true;
      await assert.rejects(() => engine.runOrdersAndStockCruise({ pullOnly: true }), /truncated/);
      assert.ok(sent.some((a) => a.kind === "overflow_csv" && a.severity === "warn"));
      shouldThrowTruncated = false;
      await withTempDir("wxtz-overflow-csv-", async (hotDir) => {
        engine.updateConfig({ csvHotFolderDir: hotDir });
        fs.writeFileSync(path.join(hotDir, "aftersales.csv"), "\uFEFF子订单编号,售后状态,售后原因\r\n", "utf8");
        fs.writeFileSync(path.join(hotDir, "orders.csv"), "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n", "utf8");
        const nextPull = await engine.runOrdersAndStockCruise({ pullOnly: true });
        assert.equal(nextPull.orders.captureMetrics?.orderCaptureMethod, "scheduled_csv");
      });
    },
  );
});

test("[A3-7 & A3-8] P0-10 silent failure alerts in runExclusive and P1-02 entry riskPaused guards", async () => {
  const { notifier, sent } = makeSpyNotifier();
  let adapterCalls = 0;

  await withEngine(
    {
      alertNotifier: notifier,
      initialConfig: { alertWebhookUrl: "https://hook.example.com/alert", alertWebhookEnabled: true, enableAutoStockCruise: false },
      adapterOverrides: {
        async pullOrdersAndAftersales() { adapterCalls++; throw new Error("network boom"); },
        async executeDispatchWave() { adapterCalls++; throw new Error("dispatch rpc boom"); },
        async reconcileParcelsAndBills() { adapterCalls++; throw new Error("reconcile boom"); },
      },
      egoDriver: new DoudianEgoCdpDriver({
        transport: makeTransport({
          async capturePassiveJson() { adapterCalls++; throw new Error("sweep boom"); },
        }),
      }),
    },
    async ({ engine }) => {
      await assert.rejects(() => engine.runOrdersAndStockCruise({ pullOnly: true }), /network boom/);
      await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), /dispatch rpc boom/);
      await assert.rejects(() => engine.reconcileParcelsAndBills(), /reconcile boom/);

      assert.ok(sent.some((a) => a.kind === "task_failed_sync_orders" && a.severity === "warn"));
      assert.ok(sent.some((a) => a.kind === "task_failed_dispatching" && a.severity === "warn"));
      assert.ok(sent.some((a) => a.kind === "task_failed_reconciling" && a.severity === "warn"));

      // Trip riskPaused via runDeltaProbe
      const pausedEngine = new WorkstationAutopilotEngine({
        adapter: makeMockAdapter({
          async pullOrdersAndAftersales() { adapterCalls++; return { driver: "ego_cdp", ordersCount: 0, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [] }; },
          async reconcileParcelsAndBills() { adapterCalls++; return { driver: "ego_cdp", newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 }; },
        }) as never,
        egoDriver: new DoudianEgoCdpDriver({
          transport: makeTransport({
            async capturePassiveJson() { adapterCalls++; return { pageUrl: "", finalUrl: "", authRedirected: false, captchaDetected: false, responses: [] }; },
          }),
        }),
        initialRiskPaused: { kind: "captcha", reason: "滑块拦截", pausedAt: Date.now() },
      });
      try {
        const before = adapterCalls;
        await assert.rejects(() => pausedEngine.runOrdersAndStockCruise({ pullOnly: true }), /RISK_PAUSED/);
        await assert.rejects(() => pausedEngine.reconcileParcelsAndBills(), /RISK_PAUSED/);
        await assert.rejects(() => pausedEngine.runReadonlySixPageSweep(), /RISK_PAUSED/);
        assert.equal(adapterCalls, before, "entry guards must reject before invoking adapter or driver");
      } finally {
        pausedEngine.dispose();
      }
    },
  );
});

test("[A3-9 & A3-11] P1-01 queue auto-resumes from paused_auth/paused_captcha and POST /api/workstation/dispatch-wal/resolve clears WAL and card", async () => {
  await withTempDir("wxtz-a3-server-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "dispatch-wal.json");
    saveDispatchCheckpoints(walPath, [
      { weaverId: "usr_w1", weaverNo: "ZJ26101", targetOrderIds: ["6948000000000000001"], status: "submitting", updatedAt: Date.now() },
      { weaverId: "usr_w2", weaverNo: "ZJ26102", targetOrderIds: ["6948000000000000002"], status: "submitting", updatedAt: Date.now() },
    ]);

    let failCaptcha = true;
    let probeHealthy = false;
    let reconcileCount = 0;

    await withWorkstationServer(
      {
        dispatchCheckpointPath: walPath,
        transport: makeTransport({
          async runDeltaProbe() {
            return makeDeltaProbe({ ok: probeHealthy, captchaDetected: !probeHealthy });
          },
          async capturePassiveJson(p) {
            if (p.pageUrl.includes("parcelCenter")) {
              return makeCaptureByRoute({ parcels: { data: { list: [] } } })(p);
            }
            return makeCaptureByRoute({ orders: { total: 0, data: [] }, aftersales: { total: 0, data: { items: [] } } })(p);
          },
        }),
        cloudClient: makeMockCloud({}),
        initialConfig: { enableAutoStockCruise: false },
      },
      async ({ ws, req }) => {
        // Replace reconcileParcelsAndBills on adapter-like call via queue by hooking egoDriver? Actually let's enqueue reconcile and fail with CAPTCHA first:
        ws.adapter.reconcileParcelsAndBills = async () => {
          if (failCaptcha) throw new Error("CAPTCHA_REQUIRED: 触发滑块");
          reconcileCount++;
          return { driver: "ego_cdp", newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 };
        };

        const enq = await req("/api/workstation/queue/enqueue", { body: { kind: "reconcile", awaitDrain: true } });
        assert.equal(enq.status, 200);
        assert.equal(ws.taskQueue.getSnapshot().breakerState, "paused_captcha");
        assert.equal(ws.engine.getSnapshot().riskPaused?.kind, "captcha");

        // Probe while still failing -> stays paused_captcha
        const badProbe = await req("/api/workstation/risk-pause/probe", { body: {} });
        assert.equal(badProbe.status, 200);
        assert.equal(ws.taskQueue.getSnapshot().breakerState, "paused_captcha");

        // Now probe passes -> auto-resumes taskQueue and drains!
        failCaptcha = false;
        probeHealthy = true;
        const goodProbe = await req("/api/workstation/risk-pause/probe", { body: {} });
        assert.equal(goodProbe.status, 200);
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(ws.taskQueue.getSnapshot().breakerState, "closed");
        assert.equal(reconcileCount, 1);

        // Also test handleRiskResume when breakerState is paused_auth
        ws.taskQueue.pause("paused_auth");
        ws.taskQueue.enqueue({ kind: "reconcile" });
        const resumeRes = await req("/api/workstation/risk-pause/resume", { body: {} });
        assert.equal(resumeRes.status, 200);
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(ws.taskQueue.getSnapshot().breakerState, "closed");
        assert.equal(reconcileCount, 2);

        // Trigger DispatchWalStuckError on executeDispatchWave so WAL cards appear
        await assert.rejects(() => ws.engine.executeDispatchWave({ mode: "full_auto" }), DispatchWalStuckError);
        assert.equal(ws.engine.getSnapshot().exceptions.filter((c) => c.kind === "dispatch_wal_stuck").length, 2);

        // Validation: empty weaverId -> 400
        const badResolve = await req("/api/workstation/dispatch-wal/resolve", { body: { weaverId: "  " } });
        assert.equal(badResolve.status, 400);

        // Validation: weaverId alone without checkpointKey or orderIds -> 400 (no blanket weaver-wide release)
        const untargetedResolve = await req("/api/workstation/dispatch-wal/resolve", { body: { weaverId: "usr_w1" } });
        assert.equal(untargetedResolve.status, 400);

        // Resolve usr_w1 with targeted orderIds -> removes usr_w1 checkpoint & card, keeps usr_w2
        const okResolve = await req("/api/workstation/dispatch-wal/resolve", {
          body: { weaverId: "usr_w1", orderIds: ["6948000000000000001"] },
        });
        assert.equal(okResolve.status, 200);
        const body = (await okResolve.json()) as { ok: boolean; data: { exceptions: Array<{ kind: string; weaverId?: string }>; recentLogs: Array<{ text: string }> } };
        assert.equal(body.ok, true);
        const remainingCards = body.data.exceptions.filter((c) => c.kind === "dispatch_wal_stuck");
        assert.equal(remainingCards.length, 1);
        assert.equal(remainingCards[0]?.weaverId, "usr_w2");
        assert.ok(body.data.recentLogs.some((l) => l.text.includes("usr_w1")));
      },
    );
  });
});

test("[A3-10] P0-13 instance lock handles live conflict, stale lock recovery, owner-only release, EADDRINUSE exit, and taskQueue persist write failure", async () => {
  // 1) resolveWorkstationStatePath
  assert.equal(resolveWorkstationStatePath({ statePath: "/tmp/custom.json" }), "/tmp/custom.json");
  assert.equal(resolveWorkstationStatePath({ transport: makeTransport() }), null);
  assert.equal(resolveWorkstationStatePath({}, { WXTZ_STATE_PATH: "/tmp/env-state.json" }), "/tmp/env-state.json");

  await withTempDir("wxtz-a3-lock-", async (tmpDir) => {
    const statePath = path.join(tmpDir, "workstation-state.json");
    const lockPath = `${statePath}.lock`;

    // 2) Live PID conflict
    const lock1 = acquireWorkstationInstanceLock(statePath, process.pid);
    assert.equal(lock1.acquired, true);
    const conflict = acquireWorkstationInstanceLock(statePath, process.pid + 1);
    assert.equal(conflict.acquired, false);
    if (!conflict.acquired) assert.equal(conflict.holderPid, process.pid);

    // Owner-only release: if lock file was replaced by another PID, release() does not unlink it
    fs.writeFileSync(lockPath, "987654", "utf8");
    if (lock1.acquired) lock1.release();
    assert.equal(fs.existsSync(lockPath), true, "release() must not remove lock owned by another pid");

    // 3) Stale PID (dead PID & non-numeric) recovery
    const lock2 = acquireWorkstationInstanceLock(statePath, process.pid);
    assert.equal(lock2.acquired, true, "must recover dead PID stale lock");
    if (lock2.acquired) lock2.release();
    assert.equal(fs.existsSync(lockPath), false);

    fs.writeFileSync(lockPath, "not-a-pid", "utf8");
    const lock3 = acquireWorkstationInstanceLock(statePath, process.pid);
    assert.equal(lock3.acquired, true, "must recover non-numeric stale lock");
    if (lock3.acquired) lock3.release();

    // 4) Real CLI spawn: rejects when lock is held by live PID, and exits 1 on EADDRINUSE
    const spawnServer = (envExtra: Record<string, string>) =>
      new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [WORKSTATION_SERVER_PATH], {
          env: {
            ...process.env,
            WXTZ_SIM_ONLY: "1",
            WXTZ_DOUDIAN_ORIGIN: "http://127.0.0.1:3906",
            WXTZ_DISABLE_CAFFEINATE: "1",
            ...envExtra,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (d) => { stderr += String(d); });
        const timer = setTimeout(() => { child.kill("SIGKILL"); }, 5000);
        child.on("exit", (code) => { clearTimeout(timer); resolve({ code, stderr }); });
      });

    // Live lock held by current test process
    const liveLock = acquireWorkstationInstanceLock(statePath, process.pid);
    const lockConflictExit = await spawnServer({ WXTZ_STATE_PATH: statePath, WXTZ_WORKSTATION_PORT: "0" });
    assert.equal(lockConflictExit.code, 1);
    assert.match(lockConflictExit.stderr, /已有实例正在运行/);
    if (liveLock.acquired) liveLock.release();

    // Port conflict (EADDRINUSE) with unused statePath
    const occupied = http.createServer();
    await new Promise<void>((r) => occupied.listen(0, "127.0.0.1", r));
    const busyPort = (occupied.address() as net.AddressInfo).port;
    const eaddrStatePath = path.join(tmpDir, "eaddr-state.json");
    try {
      const portConflictExit = await spawnServer({
        WXTZ_STATE_PATH: eaddrStatePath,
        WXTZ_WORKSTATION_PORT: String(busyPort),
        WXTZ_WORKSTATION_HOST: "127.0.0.1",
      });
      assert.equal(portConflictExit.code, 1);
      assert.match(portConflictExit.stderr, /EADDRINUSE/);
      assert.equal(fs.existsSync(`${eaddrStatePath}.lock`), false, "lock must be released on EADDRINUSE exit");
    } finally {
      await new Promise<void>((r) => occupied.close(() => r()));
    }

    // 5) taskQueue.persist() logs console.error without throwing when writeFileAtomic0600 fails
    const badQueueDir = path.join(tmpDir, "queue-as-dir");
    fs.mkdirSync(badQueueDir, { recursive: true });
    const errs: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => { errs.push(args.map(String).join(" ")); };
    try {
      const q = new WorkstationTaskQueue({
        queuePath: badQueueDir,
        executor: async () => ({}),
      });
      assert.doesNotThrow(() => q.enqueue({ kind: "sync_orders" }));
      assert.ok(errs.some((m) => m.includes("队列持久化写入失败")));
      q.dispose();
    } finally {
      console.error = origConsoleError;
    }
  });
});

test("[A3-12] P1-10 tickDailySchedule refreshes cloudSettings after 5m and addressPrefillWriter rejects duplicate weaverNo/alias short code", async () => {
  let settingsCalls = 0;
  let shipPolicy: "manual" | "single" = "manual";
  let nowMs = Date.parse("2026-12-11T15:31:00+08:00");

  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => {
      settingsCalls++;
      return { doudian: { driver: "ego_cdp", shipPolicy } };
    },
  });

  await withEngine(
    {
      cloud,
      nowFn: () => nowMs,
      initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", autoReconcileDaily: false },
    },
    async ({ engine }) => {
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "none");
      assert.equal(settingsCalls, 1);

      // Within 5m -> uses cached cloudSettings
      nowMs += 4 * 60_000;
      shipPolicy = "single";
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "none");
      assert.equal(settingsCalls, 1);

      // Past 5m -> re-fetches cloudSettings, observes updated shipPolicy="single", and dispatches!
      nowMs += 2 * 60_000;
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
      assert.equal(settingsCalls, 2);
    },
  );

  // addressPrefillWriter duplicate short code check
  let prefillCalled = 0;
  const baseOpts = {
    transport: makeTransport({
      async executeAddressModalPrefill() {
        prefillCalled++;
        return { ok: true, readyForSmsInput: true };
      },
    }),
    locators: {
      version: 1,
      passiveJsonEndpoints: {
        goodsList: { pageUrl: "", urlPatterns: [] },
        orderList: { pageUrl: "", urlPatterns: [] },
        aftersaleList: { pageUrl: "", urlPatterns: [] },
        parcelCenter: { pageUrl: "", urlPatterns: [] },
        addressList: { pageUrl: "", urlPatterns: [] },
        shippingBill: { pageUrl: "", urlPatterns: [] },
      },
      writers: {
        productClone: { titleInput: "", publishButton: "" },
        stockDrawer: { editStockButton: "", saveButton: "" },
        onlinePost: { addressSelect: "", carrierSelect: "", submitButton: "" },
        addressModal: { smartFillInput: "", submitButton: "" },
      },
    } as never,
    addressBook: {
      addAddressBlockedToday: false,
      normalAddressCount: 1,
      addresses: [
        {
          id: "addr_1",
          userName: "D1-ZJ26108-林姨",
          weaverNo: "ZJ26108",
          mobile: "13800001111",
          province: "浙江省",
          city: "杭州市",
          district: "西湖区",
          detail: "文三路100号",
          isDefaultReturn: false,
          isSendDefault: false,
          afterSaleNote: "",
          canDeleteByPlatform: true,
        },
      ],
    },
  };

  const dupByNo = await withTestBrowserLock((lockToken) => runWeaverAddressSyncWriter(
    {
      kind: "prefill_new",
      weaverId: "usr_w1",
      weaverNo: "ZJ26108",
      alias: "D1-ZJ26108-林姨新",
      contactPhone: "13800002222",
      province: "浙江省",
      city: "杭州市",
      district: "西湖区",
      detail: "文三路200号",
    },
    { ...baseOpts, lockToken },
  ));
  assert.equal(dupByNo.readyForSmsInput, false);
  assert.equal(dupByNo.blockReason, "抖店已存在同短码旧地址，请先删旧址再新建");

  const dupByAliasOnly = await withTestBrowserLock((lockToken) => runWeaverAddressSyncWriter(
    {
      kind: "prefill_new",
      weaverId: "usr_w1",
      alias: "D1-ZJ26108-林姨新",
      contactPhone: "13800002222",
      province: "浙江省",
      city: "杭州市",
      district: "西湖区",
      detail: "文三路200号",
    },
    { ...baseOpts, lockToken },
  ));
  assert.equal(dupByAliasOnly.readyForSmsInput, false);
  assert.equal(dupByAliasOnly.blockReason, "抖店已存在同短码旧地址，请先删旧址再新建");
  assert.equal(prefillCalled, 0);

  const uniqueRes = await withTestBrowserLock((lockToken) => runWeaverAddressSyncWriter(
    {
      kind: "prefill_new",
      weaverId: "usr_w2",
      weaverNo: "ZJ26999",
      alias: "D1-ZJ26999-王姨",
      contactPhone: "13800003333",
      province: "浙江省",
      city: "杭州市",
      district: "西湖区",
      detail: "文三路300号",
    },
    { ...baseOpts, lockToken },
  ));
  assert.equal(uniqueRes.readyForSmsInput, true);
  assert.equal(prefillCalled, 1);
});

test("[MUST-3 & SHOULD-3 & SHOULD-5] postal 400012 does not risk-pause, CAPTCHA_REQUIRED (http_403) stays captcha, and dispose prevents in-flight probe timer leak", async () => {
  await withEngine(
    {
      adapterOverrides: {
        async executeDispatchWave() {
          throw new Error("直连下单失败：收件地址邮编 400012 超区不可发");
        },
      },
    },
    async ({ engine }) => {
      await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), /邮编 400012/);
      assert.equal(engine.getSnapshot().riskPaused, undefined);
    },
  );

  await withEngine(
    {
      adapterOverrides: {
        async executeDispatchWave() {
          throw new Error("CAPTCHA_REQUIRED: 直连下单触发安全验证（http_403）");
        },
      },
    },
    async ({ engine }) => {
      await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), /CAPTCHA_REQUIRED/);
      assert.equal(engine.getSnapshot().riskPaused?.kind, "captcha");
    },
  );

  let releaseProbe!: () => void;
  let probeCb!: () => void;
  let disposed = false;
  const origSetTimeout = globalThis.setTimeout;
  const timeoutsAfterDispose: number[] = [];
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (disposed) { timeoutsAfterDispose.push(Number(delay ?? 0)); return { unref() {} } as unknown as NodeJS.Timeout; }
    if (delay === 60_000) { probeCb = () => fn(...args); return { unref() {} } as unknown as NodeJS.Timeout; }
    return origSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout;
  try {
    const egoDriver = new DoudianEgoCdpDriver({
      transport: makeTransport({
        async runDeltaProbe() {
          await new Promise<void>((r) => { releaseProbe = r; });
          return makeDeltaProbe({ ok: false, captchaDetected: true });
        },
      }),
    });
    const eng = new WorkstationAutopilotEngine({
      adapter: new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver }),
      egoDriver,
      initialConfig: { autopilotEnabled: true, autoResumeAfterVerify: true },
      initialRiskPaused: { kind: "captcha", reason: "滑块", pausedAt: Date.now() },
    });
    probeCb();
    await new Promise((r) => origSetTimeout(r, 10));
    eng.dispose();
    disposed = true;
    releaseProbe();
    await new Promise((r) => origSetTimeout(r, 20));
    assert.deepEqual(timeoutsAfterDispose, []);
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test("[SHOULD-2b] POST /api/workstation/dispatch-wal/resolve returns 409 when engine is running", async () => {
  await withTempDir("wxtz-a3-should2b-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "wal.json");
    let releaseWave: (() => void) | undefined;
    let enteredWave!: () => void;
    const waveReady = new Promise<void>((r) => { enteredWave = r; });
    await withWorkstationServer(
      {
        statePath: path.join(tmpDir, "state.json"),
        queuePath: null,
        dispatchCheckpointPath: walPath,
        incidentsDir: null,
        cloudClient: makeMockCloud({
          "admin.listDoudianDispatchQueue": () => ({
            groups: [{ weaverId: "usr_w1", weaverNo: "ZJ1", doudianAddressAlias: "D1-ZJ1-A", commaOrderIds: "O1", riskLevel: "normal" }],
          }),
          "admin.importDouyinLogistics": () => ({ imported: 1, matched: 1 }),
        }),
        transport: makeTransport({
          capturePassiveJson: makeCaptureByRoute({ aftersales: { total: 0, data: { items: [] } }, parcels: { data: { list: [] } } }),
          async executeOnlinePostGroup({ input }) {
            enteredWave();
            await new Promise<void>((r) => { releaseWave = r; });
            const snap = {
              selectedOrderIds: [...input.targetOrderIds], matchedAddressOptions: [input.doudianAddressAlias!], duplicateAddressDetected: false,
              verifiedUniqueAddressCount: 1, selectedAddressText: input.doudianAddressAlias!, selectedCarrierText: "韵达快递",
              estimatedFreightFen: 500, blockingAlerts: [], rowRefundedOrderIds: [],
            };
            return { ok: true, submitted: true, firstSnapshot: snap, secondSnapshot: snap, capturedTrackingNos: ["SF9999999999"] };
          },
        }),
      },
      async ({ ws, req }) => {
        const p = ws.engine.executeDispatchWave({ mode: "full_auto" });
        try {
          let waitTimer: NodeJS.Timeout | undefined;
          await Promise.race([
            waveReady,
            p.then(() => { throw new Error("executeDispatchWave resolved before entering executeOnlinePostGroup"); }),
            new Promise<never>((_res, rej) => {
              waitTimer = setTimeout(() => rej(new Error("Timed out waiting for executeOnlinePostGroup")), 5_000);
            }),
          ]).finally(() => {
            if (waitTimer) clearTimeout(waitTimer);
          });
          assert.ok(loadDispatchCheckpoints(walPath).some((c) => c.weaverId === "usr_w1" && c.status === "submitting"));
          const busyRes = await req("/api/workstation/dispatch-wal/resolve", { body: { weaverId: "usr_w1", orderIds: ["O1"] } });
          assert.equal(busyRes.status, 409);
          const busyBody = (await busyRes.json()) as { code?: string };
          assert.equal(busyBody.code, "WORKSTATION_BUSY");
          assert.ok(loadDispatchCheckpoints(walPath).some((c) => c.weaverId === "usr_w1" && c.status === "submitting"));
        } finally {
          releaseWave?.();
        }
        await p;
      },
    );
  });
});

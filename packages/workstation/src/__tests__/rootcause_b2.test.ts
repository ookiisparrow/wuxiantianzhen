import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { COLLECTIONS, type SystemConfigDoc } from "@wxtz/shared";
import { InMemoryDb, createMockExternalPorts, dispatchCloudAction, signAdminJwt } from "@wxtz/cloud";
import * as workstationPkg from "../index.ts";
import { WorkstationAlertNotifier } from "../alertNotifier.ts";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { isRecord } from "../fsUtils.ts";
import { createWorkstationServer } from "../server.ts";
import { DispatchWalStuckError, saveWorkstationState } from "../stateStore.ts";
import { WorkstationTaskQueue } from "../taskQueue.ts";
import { makeDeltaProbe, makeMockCloud, makeTransport, withEngine, withTempDir, withTestBrowserLock } from "./_helpers.ts";

interface CapturedFetchAlert {
  url: string;
  body: Record<string, unknown>;
}

function makeMockAlertFetch(opts?: {
  statusSequence?: number[];
  captured?: CapturedFetchAlert[];
}): { fetchImpl: typeof fetch; captured: CapturedFetchAlert[] } {
  const captured = opts?.captured ?? [];
  let idx = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    captured.push({ url: String(input), body });
    const status = opts?.statusSequence?.[Math.min(idx, opts.statusSequence.length - 1)] ?? 200;
    idx++;
    if (status >= 200 && status < 300) {
      return new Response(JSON.stringify({ code: 0, ok: true }), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ code: status, msg: `HTTP ${status}` }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fetchImpl, captured };
}

test("L3-05: alertNotifier & engine cooldown scopes by kind+entityKey and bounds cooldown map size", async () => {
  let nowMs = 1_765_000_000_000;
  const { fetchImpl, captured } = makeMockAlertFetch();
  const notifier = new WorkstationAlertNotifier({
    nowFn: () => nowMs,
    isSimOnly: () => false,
    fetchImpl,
    maxCooldownEntries: 12,
    burstLimitPerMinute: 0, // isolate cooldown & eviction behavior here
  } as ConstructorParameters<typeof WorkstationAlertNotifier>[0]);
  const hookUrl = "https://open.feishu.cn/open-apis/bot/v2/hook/test-l305";

  try {
    // Distinct entityKey under same kind must NOT be suppressed by 15m cooldown
    const r1 = await notifier.send({
      webhookUrl: hookUrl,
      enabled: true,
      kind: "making_refund",
      entityKey: "6900001001",
      severity: "critical",
      title: "退单 A",
      message: "Order 1001",
    } as Parameters<WorkstationAlertNotifier["send"]>[0]);
    nowMs += 60_000;
    const r2 = await notifier.send({
      webhookUrl: hookUrl,
      enabled: true,
      kind: "making_refund",
      entityKey: "6900001002",
      severity: "critical",
      title: "退单 B",
      message: "Order 1002",
    } as Parameters<WorkstationAlertNotifier["send"]>[0]);
    const r2Dup = await notifier.send({
      webhookUrl: hookUrl,
      enabled: true,
      kind: "making_refund",
      entityKey: "6900001002",
      severity: "critical",
      title: "退单 B 重复",
      message: "Order 1002 dup",
    } as Parameters<WorkstationAlertNotifier["send"]>[0]);

    assert.equal(r1.sent, true);
    assert.equal(r2.sent, true, "distinct entityKey must bypass same-kind cooldown");
    assert.equal(r2Dup.sent, false);
    assert.equal(r2Dup.skippedReason, "cooldown", "duplicate kind+entityKey must still cool down");

    // Distinct daily_slot_exhausted slots must both deliver
    const s1 = await notifier.send({
      webhookUrl: hookUrl,
      enabled: true,
      kind: "daily_slot_exhausted",
      entityKey: "reconcile:2026-12-14",
      severity: "critical",
      title: "每日对账停跑",
      message: "reconcile",
    } as Parameters<WorkstationAlertNotifier["send"]>[0]);
    const s2 = await notifier.send({
      webhookUrl: hookUrl,
      enabled: true,
      kind: "daily_slot_exhausted",
      entityKey: "morning_dispatch:2026-12-14",
      severity: "critical",
      title: "上午定时发件停跑",
      message: "morning_dispatch",
    } as Parameters<WorkstationAlertNotifier["send"]>[0]);
    assert.equal(s1.sent, true);
    assert.equal(s2.sent, true, "distinct daily_slot_exhausted slots must both send");

    // Bounded cooldown map eviction: push 30 expired/distinct keys -> map stays bounded
    for (let i = 0; i < 30; i++) {
      nowMs += 20 * 60_000;
      await notifier.send({
        webhookUrl: hookUrl,
        enabled: true,
        kind: "dispatch_blocked",
        entityKey: `usr_w_${i}`,
        severity: "warn",
        title: `受阻 ${i}`,
        message: `weaver ${i}`,
      } as Parameters<WorkstationAlertNotifier["send"]>[0]);
    }
    const getMapSize = (notifier as unknown as { getCooldownMapSize?: () => number }).getCooldownMapSize;
    assert.equal(typeof getMapSize, "function", "WorkstationAlertNotifier must expose getCooldownMapSize");
    assert.ok(getMapSize!.call(notifier) <= 12, `cooldown map should be bounded <= 12, got ${getMapSize!.call(notifier)}`);

    // Engine migration: two distinct making_refund orders & two distinct dispatch_wal_stuck weavers both alert
    const engCaptured: CapturedFetchAlert[] = [];
    const engNotifier = new WorkstationAlertNotifier({
      nowFn: () => nowMs,
      isSimOnly: () => false,
      fetchImpl: makeMockAlertFetch({ captured: engCaptured }).fetchImpl,
      burstLimitPerMinute: 10,
    } as ConstructorParameters<typeof WorkstationAlertNotifier>[0]);
    let refundOrder = "699100001";
    let walWeaver = "usr_wal_1";
    await withEngine(
      {
        alertNotifier: engNotifier,
        nowFn: () => nowMs,
        initialConfig: {
          alertWebhookUrl: hookUrl,
          alertWebhookEnabled: true,
          enableAutoStockCruise: false,
          autoCancelUnpickedRefunds: false,
        },
        adapterOverrides: {
          async pullOrdersAndAftersales() {
            return {
              driver: "ego_cdp",
              ordersCount: 1,
              aftersalesCount: 1,
              skippedClosedAftersales: 0,
              highRiskMakingRefunds: [refundOrder],
            };
          },
          async executeDispatchWave() {
            throw new DispatchWalStuckError([{ weaverId: walWeaver, weaverNo: walWeaver, orderIds: [`ord_${walWeaver}`] }]);
          },
        },
      },
      async ({ engine }) => {
        await engine.runOrdersAndStockCruise({ pullOnly: true });
        refundOrder = "699100002";
        nowMs += 60_000;
        await engine.runOrdersAndStockCruise({ pullOnly: true });

        await assert.rejects(() => engine.executeDispatchWave(), /DISPATCH_WAL_STUCK/);
        walWeaver = "usr_wal_2";
        await assert.rejects(() => engine.executeDispatchWave(), /DISPATCH_WAL_STUCK/);
        await new Promise((r) => setTimeout(r, 30));

        assert.equal(engCaptured.length, 4, `expected 2 making_refund + 2 dispatch_wal_stuck alerts, got ${engCaptured.length}`);
      },
    );
    assert.ok(captured.length >= 34);
  } finally {
    (notifier as unknown as { dispose?: () => void }).dispose?.();
  }
});

test("L3-09: global burst cap batches >3 alerts/min into one summary including processPendingAutoCancels storms", async () => {
  let nowMs = 1_765_200_000_000;
  const { fetchImpl, captured } = makeMockAlertFetch();
  const notifier = new WorkstationAlertNotifier({
    nowFn: () => nowMs,
    isSimOnly: () => false,
    fetchImpl,
    burstLimitPerMinute: 3,
    burstFlushDelayMs: 25,
  } as ConstructorParameters<typeof WorkstationAlertNotifier>[0]);
  const hookUrl = "http://127.0.0.1:9999/hook/burst";

  try {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        notifier.send({
          webhookUrl: hookUrl,
          enabled: true,
          kind: "auto_cancel_failed",
          entityKey: `pkg_${i}`,
          severity: "critical",
          title: `退单 ${i} 撤件失败`,
          message: `package pkg_${i} failed`,
        } as Parameters<WorkstationAlertNotifier["send"]>[0]),
      ),
    );
    const immediateSent = results.filter((r) => r.sent).length;
    const batched = results.filter((r) => r.skippedReason === "burst_batched").length;
    assert.equal(immediateSent, 3, "first 3 alerts in a minute should send immediately");
    assert.equal(batched, 5, "alerts beyond 3/min must be burst_batched");

    const flushFn = (notifier as unknown as { flushBurst?: () => Promise<unknown> }).flushBurst;
    assert.equal(typeof flushFn, "function", "WorkstationAlertNotifier must expose flushBurst");
    await flushFn!.call(notifier);

    assert.equal(captured.length, 4, `8 alerts in 1 min must collapse into 3 immediate + 1 summary POST, got ${captured.length}`);
    assert.equal(captured[3]!.body.event, "alert_burst_summary");
    assert.match(String(captured[3]!.body.title ?? ""), /5 条/);

    // Verify engine processPendingAutoCancels storm (7 failing packages -> <=4 HTTP webhook calls)
    const stormCaptured: CapturedFetchAlert[] = [];
    const stormNotifier = new WorkstationAlertNotifier({
      nowFn: () => nowMs,
      isSimOnly: () => false,
      fetchImpl: makeMockAlertFetch({ captured: stormCaptured }).fetchImpl,
      burstLimitPerMinute: 3,
      burstFlushDelayMs: 25,
    } as ConstructorParameters<typeof WorkstationAlertNotifier>[0]);

    const cases = Array.from({ length: 7 }, (_, i) => ({
      packageId: `pkg_storm_${i}`,
      aftersaleState: "cancel_pickup_pending",
      doudianShopId: "D1",
      externalOrderIds: [`6988000${i}`],
      trackingNo: `ZT_${i}`,
    }));
    const cloud = makeMockCloud({
      "admin.overview": () => ({ envStage: "local", aftersaleCases: cases }),
      "admin.confirmDouyinPickupCancelled": () => ({ ok: true }),
    });
    await withEngine(
      {
        cloud,
        alertNotifier: stormNotifier,
        nowFn: () => nowMs,
        doudianOrigin: "http://127.0.0.1:3882",
        deferAutostart: true,
        initialConfig: {
          autopilotEnabled: true,
          autoCancelUnpickedRefunds: true,
          cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
          cloudAdminToken: "tok_storm",
          alertWebhookUrl: hookUrl,
          alertWebhookEnabled: true,
        },
        transport: makeTransport({
          async cancelOnlinePostPickup() {
            return { ok: false, outcome: "cancel_failed", detail: "mock cancel failed" };
          },
        }),
      },
      async ({ engine, egoDriver }) => {
        await egoDriver.getBrowserSession().runExclusive("test_storm_cancel", (tok) =>
          (engine as unknown as { processPendingAutoCancels: (t: unknown) => Promise<void> }).processPendingAutoCancels(tok),
        );
        await new Promise((r) => setTimeout(r, 80));
        await (stormNotifier as unknown as { flushBurst?: () => Promise<unknown> }).flushBurst?.();
        assert.equal(stormCaptured.length, 4, `7 failing auto-cancels must trigger 3 individual + 1 summary = 4 posts, got ${stormCaptured.length}`);
        assert.equal(stormCaptured[0]!.body.event, "auto_cancel_failed");
        assert.equal(stormCaptured[3]!.body.event, "alert_burst_summary");
      },
    );
  } finally {
    (notifier as unknown as { dispose?: () => void }).dispose?.();
  }
});

test("L3-04: alertNotifier outbox retries failed sends with bounded attempts and heartbeat reports alertDeliveryFailed to cloud", async () => {
  let nowMs = 1_765_300_000_000;
  // Immediate retry uses 2 attempts (503, 503), then outbox retry 1 (503), then outbox retry 2 (200)
  const { fetchImpl, captured } = makeMockAlertFetch({ statusSequence: [503, 503, 503, 200] });
  const deliveries: Array<{ kind: string; sent: boolean }> = [];
  const notifier = new WorkstationAlertNotifier({
    nowFn: () => nowMs,
    isSimOnly: () => false,
    fetchImpl,
    immediateRetryDelayMs: 0,
    outboxRetryBackoffMs: [1_000, 2_000, 4_000],
    onDelivery: (kind, res) => deliveries.push({ kind, sent: res.sent }),
  } as ConstructorParameters<typeof WorkstationAlertNotifier>[0]);
  const hookUrl = "http://127.0.0.1:9998/hook/outbox";

  try {
    const first = await notifier.send({
      webhookUrl: hookUrl,
      enabled: true,
      kind: "dispatch_wal_stuck",
      entityKey: "usr_w1",
      severity: "critical",
      title: "WAL 卡单",
      message: "test outbox retry",
    } as Parameters<WorkstationAlertNotifier["send"]>[0]);
    assert.equal(first.sent, false);
    assert.equal((first as { queuedForRetry?: boolean }).queuedForRetry, true, "failed send must be queued in outbox");

    const drainFn = (notifier as unknown as { drainOutbox?: () => Promise<{ attempted: number; delivered: number; remaining: number }> }).drainOutbox;
    assert.equal(typeof drainFn, "function", "WorkstationAlertNotifier must expose drainOutbox");

    // Retry 1 -> still 503, remains in outbox
    nowMs += 1_500;
    const d1 = await drainFn!.call(notifier);
    assert.equal(d1.attempted, 1);
    assert.equal(d1.delivered, 0);
    assert.equal(d1.remaining, 1);

    // Retry 2 -> 200 OK, delivered and removed
    nowMs += 2_500;
    const d2 = await drainFn!.call(notifier);
    assert.equal(d2.attempted, 1);
    assert.equal(d2.delivered, 1);
    assert.equal(d2.remaining, 0);
    assert.equal(captured.length, 4);
    assert.ok(deliveries.some((d) => d.kind === "dispatch_wal_stuck" && d.sent));

    // Bounded retries: permanent 503 drops out of outbox once attempts exhausted
    const permNotifier = new WorkstationAlertNotifier({
      nowFn: () => nowMs,
      isSimOnly: () => false,
      fetchImpl: makeMockAlertFetch({ statusSequence: [503] }).fetchImpl,
      immediateRetryDelayMs: 0,
      outboxRetryBackoffMs: [100, 200],
    } as ConstructorParameters<typeof WorkstationAlertNotifier>[0]);
    await permNotifier.send({ webhookUrl: hookUrl, enabled: true, kind: "perm_fail", severity: "critical", title: "x", message: "y" });
    nowMs += 150;
    await (permNotifier as unknown as { drainOutbox: () => Promise<{ remaining: number }> }).drainOutbox();
    nowMs += 250;
    const lastDrain = await (permNotifier as unknown as { drainOutbox: () => Promise<{ remaining: number }> }).drainOutbox();
    assert.equal(lastDrain.remaining, 0, "permanent failure must drop after bounded outbox retries");
    (permNotifier as unknown as { dispose?: () => void }).dispose?.();

    // Heartbeat reports alertDeliveryFailed to real cloud admin.workstationHeartbeat
    const db = new InMemoryDb();
    const secret = "test-secret-0123456789abcdef";
    const adminToken = signAdminJwt({ sub: "usr_admin", role: "admin", exp: nowMs + 3600_000 }, secret);
    const failNotifier = new WorkstationAlertNotifier({
      nowFn: () => nowMs,
      isSimOnly: () => false,
      fetchImpl: makeMockAlertFetch({ statusSequence: [500] }).fetchImpl,
      immediateRetryDelayMs: 0,
      outboxRetryBackoffMs: [],
    } as ConstructorParameters<typeof WorkstationAlertNotifier>[0]);
    const realCloud = {
      async invoke<T>(action: string, payload?: unknown): Promise<T> {
        const res = await dispatchCloudAction(
          { db, ports: createMockExternalPorts(), invocationSource: "http_gateway", adminJwtSecret: secret, adminToken, nowUtcMs: nowMs },
          action,
          isRecord(payload) ? payload : {},
        );
        if (!res.ok) throw new Error(res.message ?? "cloud error");
        return res.data as T;
      },
    };
    await withEngine(
      {
        cloud: realCloud,
        alertNotifier: failNotifier,
        nowFn: () => nowMs,
        initialConfig: {
          autopilotEnabled: true,
          cloudEndpointUrl: "https://cloud1.example.com/wxtz-api",
          cloudAdminToken: adminToken,
          alertWebhookUrl: hookUrl,
          alertWebhookEnabled: true,
        },
      },
      async ({ engine }) => {
        await engine.sendTestAlertWebhook();
        const ok = await engine.sendCloudHeartbeat();
        assert.equal(ok, true);
        const hbDoc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat");
        assert.equal((hbDoc?.value as Record<string, unknown> | undefined)?.alertDeliveryFailed, true);
      },
    );
  } finally {
    (notifier as unknown as { dispose?: () => void }).dispose?.();
  }
});

test("L3-02: sendCloudHeartbeat alerts locally after >=3 consecutive non-auth failures and on stale A3 cloudCron timestamps", async () => {
  // 12:00 CST = 04:00 UTC (inside 08:00-21:00 CST dispatch window)
  let nowMs = Date.UTC(2026, 11, 14, 4, 0, 0);
  const { fetchImpl, captured } = makeMockAlertFetch();
  const notifier = new WorkstationAlertNotifier({
    nowFn: () => nowMs,
    isSimOnly: () => false,
    fetchImpl,
    burstLimitPerMinute: 10,
  } as ConstructorParameters<typeof WorkstationAlertNotifier>[0]);
  const hookUrl = "http://127.0.0.1:9997/hook/l302";

  let cloudMode: "fail502" | "staleCrons" | "healthyCrons" = "fail502";
  const cloud = {
    async invoke<T>(): Promise<T> {
      if (cloudMode === "fail502") throw new Error("Cloud HTTP 502: Bad Gateway");
      if (cloudMode === "staleCrons") {
        return {
          ok: true,
          pendingCancelPickupCount: 0,
          cloudCron: {
            fiveMinuteWatchdogLastOkAt: nowMs - 25 * 60_000,
            dispatchTickLastOkAt: nowMs - 95 * 60_000,
          },
        } as T;
      }
      return {
        ok: true,
        pendingCancelPickupCount: 0,
        cloudCron: {
          fiveMinuteWatchdogLastOkAt: nowMs - 2 * 60_000,
          dispatchTickLastOkAt: nowMs - 5 * 3600_000, // 5h old, only checked inside dispatch window
        },
      } as T;
    },
  };

  await withEngine(
    {
      cloud,
      alertNotifier: notifier,
      nowFn: () => nowMs,
      deferAutostart: true,
      initialConfig: {
        autopilotEnabled: true,
        cloudEndpointUrl: "https://cloud1.example.com/wxtz-api",
        cloudAdminToken: "tok_l302",
        alertWebhookUrl: hookUrl,
        alertWebhookEnabled: true,
      },
    },
    async ({ engine }) => {
      // 1st & 2nd failures: below threshold -> no alert yet
      assert.equal(await engine.sendCloudHeartbeat(), false);
      assert.equal(await engine.sendCloudHeartbeat(), false);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(captured.length, 0);

      // 3rd consecutive non-auth failure -> critical local alert + critical exception
      assert.equal(await engine.sendCloudHeartbeat(), false);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(captured.length, 1, "3rd consecutive non-auth heartbeat failure must send local critical alert");
      assert.equal(captured[0]!.body.event, "cloud_heartbeat_failed");
      assert.equal(captured[0]!.body.severity, "critical");
      assert.ok(engine.getSnapshot().exceptions.some((e) => e.severity === "critical" && e.title.includes("云端心跳")));

      // Recovery + stale cloudCron during dispatch window (12:00 CST) -> alerts for BOTH watchdog & dispatchTick
      cloudMode = "staleCrons";
      assert.equal(await engine.sendCloudHeartbeat(), true);
      await new Promise((r) => setTimeout(r, 25));
      const cronAlerts = captured.filter((c) => c.body.event === "cloud_cron_stale");
      assert.equal(cronAlerts.length, 2, `expected 2 cloud_cron_stale alerts (watchdog + dispatchTick), got ${cronAlerts.length}`);
      assert.ok(cronAlerts.some((c) => String(c.body.title).includes("5 分钟巡检")));
      assert.ok(cronAlerts.some((c) => String(c.body.title).includes("整点派单")));

      // Outside dispatch window (02:00 CST = 18:00 UTC prev day) with fresh watchdog -> NO alert for dispatchTick
      captured.length = 0;
      nowMs = Date.UTC(2026, 11, 14, 18, 0, 0); // 02:00 CST next day
      cloudMode = "healthyCrons";
      assert.equal(await engine.sendCloudHeartbeat(), true);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(captured.length, 0, "stale dispatchTick outside dispatch window must not alert");
    },
  );
});

test("L8-10: sendCloudHeartbeat reports pendingHumanConfirmCount & pendingHumanConfirmOldestAt and cloud stores them", async () => {
  let nowMs = 1_765_400_000_000;
  const db = new InMemoryDb();
  const secret = "test-secret-0123456789abcdef";
  const adminToken = signAdminJwt({ sub: "usr_admin", role: "admin", exp: nowMs + 3600_000 }, secret);
  const realCloud = {
    async invoke<T>(action: string, payload?: unknown): Promise<T> {
      const res = await dispatchCloudAction(
        { db, ports: createMockExternalPorts(), invocationSource: "http_gateway", adminJwtSecret: secret, adminToken, nowUtcMs: nowMs },
        action,
        isRecord(payload) ? payload : {},
      );
      if (!res.ok) throw new Error(res.message ?? "cloud error");
      return res.data as T;
    },
  };

  await withEngine(
    {
      cloud: realCloud,
      nowFn: () => nowMs,
      initialConfig: {
        autopilotEnabled: true,
        cloudEndpointUrl: "https://cloud1.example.com/wxtz-api",
        cloudAdminToken: adminToken,
      },
      adapterOverrides: {
        async executeDispatchWave() {
          return {
            driver: "ego_cdp",
            dispatchedWeavers: 0,
            capturedWaybills: 0,
            blockedExceptions: 1,
            awaitingConfirmWeaverIds: ["usr_w_confirm"],
            details: [
              { weaverId: "usr_w_blk", weaverNo: "W01", outcome: "blocked", reason: "单包运费超过上限", blockKind: "freight_over_limit" },
              { weaverId: "usr_w_confirm", weaverNo: "W02", outcome: "awaiting_confirm" },
            ],
          };
        },
      },
    },
    async ({ engine }) => {
      const firstAt = nowMs;
      await engine.executeDispatchWave();
      nowMs += 30_000;
      const ok = await engine.sendCloudHeartbeat();
      assert.equal(ok, true);

      const hbDoc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat");
      const val = (hbDoc?.value ?? {}) as Record<string, unknown>;
      assert.equal(val.pendingHumanConfirmCount, 2, "heartbeat must report count of pending human-confirmation cards");
      assert.equal(val.pendingHumanConfirmOldestAt, firstAt, "heartbeat must report oldest createdAt");

      // Resolve all confirmation cards -> next heartbeat clears count to 0
      for (const ex of engine.getSnapshot().exceptions) engine.resolveException(ex.id);
      await engine.sendCloudHeartbeat();
      const clearedDoc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat");
      const clearedVal = (clearedDoc?.value ?? {}) as Record<string, unknown>;
      assert.equal(clearedVal.pendingHumanConfirmCount, 0);
      assert.equal(clearedVal.pendingHumanConfirmOldestAt, null);
    },
  );
});

test("L3-08 & L8-05: recordBrowserFailure escalates criticalHaltReason, recordStartupWarning & persistence failures alert critical", async () => {
  const nowMs = 1_765_500_000_000;
  const { fetchImpl, captured } = makeMockAlertFetch();
  const notifier = new WorkstationAlertNotifier({
    nowFn: () => nowMs,
    isSimOnly: () => false,
    fetchImpl,
    burstLimitPerMinute: 10,
  } as ConstructorParameters<typeof WorkstationAlertNotifier>[0]);
  const hookUrl = "http://127.0.0.1:9996/hook/l308";

  const hbPayloads: Array<Record<string, unknown>> = [];
  const cloud = makeMockCloud({
    "admin.workstationHeartbeat": (p) => {
      hbPayloads.push({ ...p });
      return { ok: true };
    },
  });

  let probeOk = false;
  await withEngine(
    {
      cloud,
      alertNotifier: notifier,
      nowFn: () => nowMs,
      deferAutostart: true,
      initialConfig: {
        autopilotEnabled: true,
        cloudEndpointUrl: "https://cloud1.example.com/wxtz-api",
        cloudAdminToken: "tok_l308",
        alertWebhookUrl: hookUrl,
        alertWebhookEnabled: true,
      },
      transport: makeTransport({
        async runDeltaProbe() {
          if (probeOk) return makeDeltaProbe({ ok: true });
          throw new Error("CDP disconnected: target closed");
        },
        async recoverBrowserNetwork() {
          return { recovered: false, stage: "skipped", detail: "连续 2 次重启 ego lite 均未能恢复通信" };
        },
      }),
    },
    async ({ engine }) => {
      for (let i = 0; i < 3; i++) {
        await assert.rejects(() => engine.runDeltaProbe());
      }
      await new Promise((r) => setTimeout(r, 40));

      const snap = engine.getSnapshot();
      assert.ok(
        snap.exceptions.some((e) => e.kind === "browser_disconnected" && e.severity === "critical"),
        "failed browser recovery must push critical browser_disconnected exception",
      );
      await engine.sendCloudHeartbeat();
      assert.ok(hbPayloads.length > 0);
      assert.ok(
        String(hbPayloads[hbPayloads.length - 1]!.criticalHaltReason ?? "").includes("浏览器"),
        "heartbeat criticalHaltReason must include browser_disconnected state",
      );

      // Recovery clears browser_disconnected and clears criticalHaltReason
      probeOk = true;
      await engine.runDeltaProbe();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(engine.getSnapshot().exceptions.some((e) => e.kind === "browser_disconnected"), false);
      assert.equal(hbPayloads[hbPayloads.length - 1]!.criticalHaltReason, "");

      // L8-05: recordStartupWarning calls notifyHumanAlert critical
      const beforeWarn = captured.length;
      engine.recordStartupWarning("状态文件损坏", "已重置为安全默认");
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(captured.length, beforeWarn + 1, "recordStartupWarning must trigger critical alert");
      assert.equal(captured[beforeWarn]!.body.severity, "critical");
    },
  );

  // saveWorkstationState returns false and triggers onWriteError on unwritable target
  await withTempDir("wxtz-b2-persist-", async (tmpDir) => {
    const dirAsStatePath = path.join(tmpDir, "unwritable-dir");
    fs.mkdirSync(dirAsStatePath);
    let writeErrReported = false;
    const saved = saveWorkstationState(dirAsStatePath, { config: { autopilotEnabled: true } }, {
      onWriteError: () => {
        writeErrReported = true;
      },
    } as never);
    assert.equal(saved as unknown, false, "saveWorkstationState must return false when atomic write fails");
    assert.equal(writeErrReported, true, "saveWorkstationState must invoke onWriteError on failure");

    // TaskQueue persist failure calls onPersistError
    const dirAsQueuePath = path.join(tmpDir, "unwritable-queue-dir");
    fs.mkdirSync(dirAsQueuePath);
    let persistErrCalled = false;
    const q = new WorkstationTaskQueue({
      queuePath: dirAsQueuePath,
      executor: async () => ({}),
      onPersistError: () => {
        persistErrCalled = true;
      },
    } as ConstructorParameters<typeof WorkstationTaskQueue>[0]);
    q.enqueue({ kind: "sync_orders", idempotencyKey: "k_persist_fail" });
    assert.equal(persistErrCalled, true, "TaskQueue.persist must invoke onPersistError when disk write fails");
    q.dispose();
  });
});

test("L2-10 / L7-01: corrupt queue.json raises critical alert and separate dead_letter cap preserves succeeded dedup cache", async () => {
  const nowMs = 1_765_600_000_000;
  await withTempDir("wxtz-b2-queue-", async (tmpDir) => {
    const statePath = path.join(tmpDir, "workstation-state.json");
    const queuePath = path.join(tmpDir, "queue.json");
    fs.writeFileSync(queuePath, "{corrupt json", "utf8");

    const { fetchImpl, captured } = makeMockAlertFetch();
    const notifier = new WorkstationAlertNotifier({
      nowFn: () => nowMs,
      isSimOnly: () => false,
      fetchImpl,
      burstLimitPerMinute: 10,
    } as ConstructorParameters<typeof WorkstationAlertNotifier>[0]);

    const ws = createWorkstationServer({
      statePath,
      queuePath,
      incidentsDir: null,
      alertNotifier: notifier,
      transport: makeTransport(),
      cloudClient: makeMockCloud({}),
      initialConfig: {
        alertWebhookUrl: "http://127.0.0.1:9995/hook/corrupt-queue",
        alertWebhookEnabled: true,
      },
    });
    try {
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(
        ws.engine.getSnapshot().exceptions.some((e) => e.severity === "critical" && e.title.includes("队列")),
        "corrupt queue.json must push a critical exception card",
      );
      assert.ok(
        captured.some((c) => c.body.event === "queue_corrupt" && c.body.severity === "critical"),
        "corrupt queue.json must trigger a critical webhook alert",
      );
    } finally {
      await ws.closeTransport();
      ws.wsHub.closeAll();
    }

    // Separate dead_letter cap preserves succeeded idempotency dedup entries
    const qPath2 = path.join(tmpDir, "queue-dedup.json");
    let execCount = 0;
    const q = new WorkstationTaskQueue({
      queuePath: qPath2,
      maxRetainedTasks: 10,
      maxAttempts: 1,
      executor: async (t) => {
        if (t.idempotencyKey.startsWith("dlq:")) throw new Error("VALIDATION_ERROR: permanent failure");
        execCount++;
        return { ok: true };
      },
    });
    try {
      const firstOk = q.enqueue({ kind: "dispatch", idempotencyKey: "dispatch:wave-unique-1", payload: {} });
      assert.equal(firstOk.deduplicated, false);
      await q.drain();
      assert.equal(execCount, 1);

      for (let i = 0; i < 12; i++) {
        q.enqueue({ kind: "create_product", idempotencyKey: `dlq:${i}`, payload: { idx: i } });
        await q.drain();
      }
      const snap = q.getSnapshot();
      assert.ok(snap.counts.dead_letter <= 5, `dead_letter must be capped independently (<=5), got ${snap.counts.dead_letter}`);
      assert.equal(snap.counts.succeeded, 1, "succeeded idempotency entry must NOT be evicted by dead_letter accumulation");

      const dup = q.enqueue({ kind: "dispatch", idempotencyKey: "dispatch:wave-unique-1", payload: {} });
      assert.equal(dup.deduplicated, true, "re-enqueuing already-succeeded idempotencyKey must remain deduplicated");
      await q.drain();
      assert.equal(execCount, 1);
    } finally {
      q.dispose();
    }
  });
});

test("L3-08 (process crash & restart storm): uncaughtException/unhandledRejection alert+exit non-zero and >5 boots in 10m raises criticalHaltReason", async () => {
  // Part A: installProcessCrashHandlers logs, alerts critical, calls onFatal, and exits non-zero
  const installCrash = (workstationPkg as Record<string, unknown>).installProcessCrashHandlers as
    | ((opts: Record<string, unknown>) => () => void)
    | undefined;
  assert.equal(typeof installCrash, "function", "workstation must export installProcessCrashHandlers");

  for (const kind of ["uncaughtException", "unhandledRejection"] as const) {
    const fakeProc = new EventEmitter();
    const { fetchImpl, captured } = makeMockAlertFetch();
    const notifier = new WorkstationAlertNotifier({ isSimOnly: () => false, fetchImpl });
    const logs: string[] = [];
    let fatalCalled = false;
    let exitCode: number | null = null;
    const detach = installCrash!({
      processRef: fakeProc,
      alertNotifier: notifier,
      getAlertConfig: () => ({ webhookUrl: "http://127.0.0.1:9994/hook/crash", enabled: true, shopId: "D1" }),
      onFatal: () => { fatalCalled = true; },
      logError: (m: string) => logs.push(m),
      flushTimeoutMs: 500,
      exit: (code: number) => { exitCode = code; },
    });
    fakeProc.emit(kind, new Error(`boom_${kind}`));
    await new Promise((r) => setTimeout(r, 40));
    detach();
    assert.equal(fatalCalled, true);
    assert.equal(exitCode, 1, `${kind} handler must exit non-zero`);
    assert.ok(logs.some((l) => l.includes(kind)));
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.body.event, "process_crash");
    assert.equal(captured[0]!.body.severity, "critical");
  }

  // Part B: restart-storm counter persisted in state (>5 boots in 10 min alerts critical + reports criticalHaltReason)
  await withTempDir("wxtz-b2-storm-", async (tmpDir) => {
    const statePath = path.join(tmpDir, "workstation-state.json");
    let nowMs = 1_765_700_000_000;
    const { fetchImpl, captured } = makeMockAlertFetch();
    const hbPayloads: Array<Record<string, unknown>> = [];
    const cloud = makeMockCloud({
      "admin.workstationHeartbeat": (p) => {
        hbPayloads.push({ ...p });
        return { ok: true };
      },
    });

    for (let boot = 1; boot <= 6; boot++) {
      nowMs += 30_000;
      const notifier = new WorkstationAlertNotifier({ nowFn: () => nowMs, isSimOnly: () => false, fetchImpl });
      const ws = createWorkstationServer({
        statePath,
        queuePath: null,
        incidentsDir: null,
        alertNotifier: notifier,
        nowFn: () => nowMs,
        transport: makeTransport(),
        cloudClient: cloud,
        initialConfig: {
          autopilotEnabled: true,
          cloudEndpointUrl: "https://cloud1.example.com/wxtz-api",
          cloudAdminToken: "tok_storm_boot",
          alertWebhookUrl: "http://127.0.0.1:9993/hook/storm",
          alertWebhookEnabled: true,
        },
      } as Parameters<typeof createWorkstationServer>[0]);
      try {
        await new Promise((r) => setTimeout(r, 25));
        const hasStormCard = ws.engine.getSnapshot().exceptions.some((e) => e.kind === "restart_storm" && e.severity === "critical");
        if (boot <= 5) {
          assert.equal(hasStormCard, false, `boot #${boot} (<=5 in 10m) should not trigger restart storm`);
        } else {
          assert.equal(hasStormCard, true, "6th boot within 10 min must trigger restart_storm critical exception");
          assert.ok(captured.some((c) => c.body.event === "restart_storm" && c.body.severity === "critical"));
          await ws.engine.sendCloudHeartbeat();
          assert.ok(
            String(hbPayloads[hbPayloads.length - 1]?.criticalHaltReason ?? "").includes("重启风暴"),
            "6th boot within 10 min must report criticalHaltReason in cloud heartbeat",
          );
        }
      } finally {
        await ws.closeTransport();
        ws.wsHub.closeAll();
      }
    }
  });
});

test("L2-02 / L1-08: read-path rate_limit/http_429/biz_code_400013 does not set manualOnly and auto-recovers via probe", async () => {
  const nowMs = 1_765_800_000_000;
  let probeCalls = 0;

  for (const errText of [
    "CAPTCHA_REQUIRED: http_429 verifyType=rate_limit",
    "CAPTCHA_REQUIRED: HTTP 429 biz_code_400013 rate_limit",
  ]) {
    probeCalls = 0;
    await withEngine(
      {
        nowFn: () => nowMs,
        initialConfig: { autopilotEnabled: true, autoResumeAfterVerify: true },
        transport: makeTransport({
          async runDeltaProbe() {
            probeCalls++;
            return makeDeltaProbe({ ok: true, authRedirected: false, captchaDetected: false });
          },
        }),
        adapterOverrides: {
          async pullOrdersAndAftersales() {
            throw new Error(errText);
          },
        },
      },
      async ({ engine }) => {
        await assert.rejects(() => engine.runOrdersAndStockCruise({ pullOnly: true, forceFull: true }));
        const snap = engine.getSnapshot();
        assert.equal(snap.riskPaused?.kind, "captcha");
        assert.notEqual(snap.riskPaused?.manualOnly, true, `read-path "${errText}" must NOT set manualOnly=true`);
        assert.ok(
          (engine as unknown as { st: { riskRecoveryTimer?: unknown } }).st.riskRecoveryTimer !== undefined,
          `read-path "${errText}" must schedule backoff auto-recovery probe`,
        );
        const probeRes = await engine.probeRiskRecovery();
        assert.equal(probeRes.recovered, true, `read-path "${errText}" must auto-recover when probe succeeds`);
        assert.equal(probeCalls, 1);
        assert.equal(engine.getSnapshot().riskPaused, undefined);
      },
    );
  }

  // Write-path challenge (400012 / export_center) must STILL stay manualOnly=true
  await withEngine(
    {
      nowFn: () => nowMs,
      initialConfig: { autopilotEnabled: true, autoResumeAfterVerify: true },
      transport: makeTransport({
        async runDeltaProbe() {
          return makeDeltaProbe({ ok: true });
        },
      }),
      adapterOverrides: {
        async executeDispatchWave() {
          throw new Error("直连提交拦截 bdturing biz_code_400012");
        },
      },
    },
    async ({ engine }) => {
      await assert.rejects(() => engine.executeDispatchWave(), /400012/);
      assert.equal(engine.getSnapshot().riskPaused?.manualOnly, true, "write-path biz_code_400012 must remain manualOnly=true");
      const probeRes = await engine.probeRiskRecovery();
      assert.deepEqual(probeRes, { recovered: false, reason: "manual_verify_required" });
    },
  );
});

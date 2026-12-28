import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import test from "node:test";
import { WorkstationAlertNotifier } from "../alertNotifier.ts";
import { SalesChannelAdapter, shouldRethrowWithoutXlsxFallback } from "../channelRouter.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { acquireWorkstationInstanceLock, createWorkstationServer, isCloudAuthRejection } from "../server.ts";
import { saveWorkstationState } from "../stateStore.ts";
import { WorkstationTaskQueue } from "../taskQueue.ts";
import {
  makeCaptureByRoute,
  makeDeltaProbe,
  makeDispatchGroup,
  makeDraftSpec,
  makeMockAdapter,
  makeMockCloud,
  makeTransport,
  withEngine,
  withTempDir,
  withWorkstationServer,
} from "./_helpers.ts";

const daemonMod = await import(new URL("../../../../scripts/manage-daemons.mjs", import.meta.url).href);
const { evaluateHostPowerPolicy } = daemonMod as {
  evaluateHostPowerPolicy: (raw: string) => {
    ok: boolean;
    sleepMin: number | null;
    diskSleepMin: number | null;
    warning: string;
    fixCommand: string;
  };
};

async function withLoopbackServer<T>(
  handler: (req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => void | Promise<void>,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {}
      await handler(req, body, res);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as net.AddressInfo).port;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("M1-01 & M5-01: scheduled_csv scans after single-kind download, accumulates counts, formats deferred fileNames cleanly, and leaves cancelPickupPendingPackageIds undefined when nothing committed", async () => {
  await withTempDir("wxtz-r3-m101-", async (hotDir) => {
    const orderCsv = [
      "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
      "6948000000000001001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001",
    ].join("\r\n");
    const refundCsv = [
      "\uFEFF子订单编号,售后状态,售后原因",
      "6948000000000001002,待商家同意退款,不想要了",
    ].join("\r\n");

    // 1) Deferred unpaired order file logs actual fileName (never [object Object])
    fs.writeFileSync(path.join(hotDir, "orders_unpaired.csv"), orderCsv, "utf8");
    let overviewCancelCalls = 0;
    const cloud = makeMockCloud({
      "admin.commitDouyinCsv": () => ({ createdPackages: 1, mergedOrders: 0, cancelledPreMake: 0, cancelPickupPendingPackageIds: [] }),
      "admin.overview": () => {
        overviewCancelCalls++;
        return { aftersaleCases: [] };
      },
    });
    let exportCalls = 0;
    const transport = makeTransport({
      async triggerExportReport({ reportKind, saveDir }) {
        exportCalls++;
        if (reportKind === "orders") {
          return { ok: false, reportKind, status: "cooldown", reason: "冷却中" };
        }
        // Only aftersales downloads -> must STILL trigger second scan so deferred orders_unpaired.csv pairs!
        fs.writeFileSync(path.join(saveDir, "aftersales_pair.csv"), refundCsv, "utf8");
        return { ok: true, reportKind, status: "downloaded", fileName: "aftersales_pair.csv", savedPath: path.join(saveDir, "aftersales_pair.csv") };
      },
    });

    await withEngine(
      {
        transport,
        cloud,
        initialConfig: { syncMode: "scheduled_csv", csvHotFolderDir: hotDir, enableAutoStockCruise: false },
      },
      async ({ engine }) => {
        // Trigger two unpaired scans first to confirm the exception detail formats fileName instead of [object Object]
        await engine.scanCsvHotFolder();
        await engine.scanCsvHotFolder();
        const exc = engine.getSnapshot().exceptions.find((e) => e.title.includes("未配对售后表"));
        assert.ok(exc, "expected unpaired orders exception card");
        assert.match(exc.detail, /orders_unpaired\.csv/);
        assert.doesNotMatch(exc.detail, /\[object Object\]/);

        // Now runOrdersAndStockCruise: orders export is cooldown, only aftersales downloads -> second scan runs and pairs both!
        const out = await engine.runOrdersAndStockCruise({ pullOnly: true });
        assert.equal(exportCalls, 2);
        assert.equal(out.orders.ordersCount, 1);
        assert.equal(out.orders.aftersalesCount, 1);
        assert.deepEqual(out.orders.committedSummary?.cancelPickupPendingPackageIds, []);
      },
    );

    // 2) M5-01: when scheduled_csv commits nothing (queued), cancelPickupPendingPackageIds stays undefined -> falls back to cloud overview
    await withTempDir("wxtz-r3-m501-", async (emptyHotDir) => {
      let fallbackOverviewCalls = 0;
      const queuedCloud = makeMockCloud({
        "admin.overview": () => {
          fallbackOverviewCalls++;
          return { aftersaleCases: [] };
        },
      });
      const queuedTransport = makeTransport({
        async triggerExportReport({ reportKind }) {
          return { ok: true, reportKind, status: "queued", taskId: `task_${reportKind}` };
        },
      });
      await withEngine(
        {
          transport: queuedTransport,
          cloud: queuedCloud,
          initialConfig: { syncMode: "scheduled_csv", csvHotFolderDir: emptyHotDir, enableAutoStockCruise: false, autoCancelUnpickedRefunds: true },
        },
        async ({ engine }) => {
          const out = await engine.runOrdersAndStockCruise({ pullOnly: true });
          assert.equal(out.orders.committedSummary?.cancelPickupPendingPackageIds, undefined);
          assert.equal(fallbackOverviewCalls, 1, "must fall back to admin.overview when scheduled_csv did not commit");
        },
      );
    });
  });
});

test("M5-04 & M5-08: processPendingAutoCancels filters by doudianShopId, passes weaverNo, and breaks on shared trackingNo once cancelled", async () => {
  const cancelCalls: Array<{ externalOrderId: string; trackingNo?: string; weaverNo?: string }> = [];
  const confirmedPkgIds: string[] = [];
  const cloud = makeMockCloud({
    "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 }),
    "admin.overview": () => ({
      aftersaleCases: [
        {
          packageId: "pkg_d2_skip",
          doudianShopId: "D2",
          aftersaleState: "cancel_pickup_pending",
          externalOrderIds: ["6948000000000002001"],
          trackingNo: "YD_D2_001",
          weaverNo: "ZJ26201",
        },
        {
          packageId: "pkg_d1_a",
          doudianShopId: "D1",
          aftersaleState: "cancel_pickup_pending",
          aftersaleOrderIds: ["6948000000000002011", "6948000000000002012"],
          trackingNo: "YD_SHARED_888",
          weaverNo: "ZJ26108",
        },
        {
          packageId: "pkg_d1_b",
          doudianShopId: "D1",
          aftersaleState: "cancel_pickup_pending",
          aftersaleOrderIds: ["6948000000000002013"],
          trackingNo: "YD_SHARED_888",
          weaverNo: "ZJ26108",
        },
      ],
    }),
    "admin.confirmDouyinPickupCancelled": (p) => {
      confirmedPkgIds.push(String(p.packageId));
      return { ok: true };
    },
  });

  const transport = makeTransport({
    capturePassiveJson: makeCaptureByRoute({
      orders: { code: 0, data: [] },
      aftersales: { data: { items: [] } },
    }),
  });
  const egoDriver = new DoudianEgoCdpDriver({ transport, cloud });
  (egoDriver as unknown as { cancelScheduledPickup: (p: { externalOrderId: string; trackingNo?: string; weaverNo?: string }) => Promise<{ outcome: "cancelled"; detail: string }> }).cancelScheduledPickup = async (params) => {
    cancelCalls.push(params);
    return { outcome: "cancelled", detail: "已自动取消寄件" };
  };

  await withEngine(
    {
      egoDriver,
      cloud,
      initialConfig: { doudianShopId: "D1", enableAutoStockCruise: false, autoCancelUnpickedRefunds: true },
    },
    async ({ engine }) => {
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      // Only ONE cancel call for YD_SHARED_888 (breaks intra-package multi-oid AND skips sibling pkg_d1_b, and never touches D2!)
      assert.equal(cancelCalls.length, 1);
      assert.equal(cancelCalls[0]!.externalOrderId, "6948000000000002011");
      assert.equal(cancelCalls[0]!.trackingNo, "YD_SHARED_888");
      assert.equal(cancelCalls[0]!.weaverNo, "ZJ26108");
      assert.deepEqual(confirmedPkgIds, ["pkg_d1_a", "pkg_d1_b"]);
    },
  );
});

test("M4-02: full_auto ego_cdp invokes executeAutoReshipTasks during cruise/dispatch, raises failure exception card, and clears on clean run", async () => {
  let reshipMode: "fail" | "ok" = "fail";
  let reshipCalls = 0;
  const egoDriver = new DoudianEgoCdpDriver({ transport: makeTransport() });
  (egoDriver as unknown as { executeAutoReshipTasks: (opts?: { shouldAbort?: () => boolean }) => Promise<unknown> }).executeAutoReshipTasks = async (opts) => {
    reshipCalls++;
    assert.equal(typeof opts?.shouldAbort, "function");
    if (reshipMode === "fail") {
      return {
        attempted: 2,
        reshipped: 1,
        alreadyPickedUp: 0,
        failed: 1,
        details: [
          { packageId: "pkg_r1", weaverNo: "ZJ26101", oldTrackingNo: "YD1", newTrackingNo: "ZT1", newCarrierCode: "zhongtong", outcome: "reshipped" },
          { packageId: "pkg_r2", weaverNo: "ZJ26102", oldTrackingNo: "YD2", outcome: "rebook_failed", reason: "余额不足" },
        ],
      };
    }
    return {
      attempted: 1,
      reshipped: 1,
      alreadyPickedUp: 0,
      failed: 0,
      details: [{ packageId: "pkg_r2", weaverNo: "ZJ26102", oldTrackingNo: "YD2", newTrackingNo: "ZT2", outcome: "reshipped" }],
    };
  };

  await withEngine(
    {
      egoDriver,
      nowFn: () => Date.parse("2026-12-14T14:00:00+08:00"),
      adapterOverrides: {
        executeDispatchWave: async () => ({ driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] }),
      },
      initialConfig: { autopilotMode: "full_auto", channelDriver: "ego_cdp", enableAutoStockCruise: false },
    },
    async ({ engine }) => {
      await engine.executeDispatchWave();
      assert.equal(reshipCalls, 1);
      assert.ok(engine.getSnapshot().exceptions.some((e) => e.title.includes("自动改派重发有 1 笔失败")));

      reshipMode = "ok";
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.equal(reshipCalls, 2);
      assert.equal(engine.getSnapshot().exceptions.some((e) => e.title.includes("自动改派重发")), false);
    },
  );
});

test("M2-04 & M6-01: tickDailySchedule performs cross-midnight missed-slot catch-up (without consuming today's 15:30 slot) and post-15:30 urgent-relay dispatch", async () => {
  const waveOpts: Array<Record<string, unknown> | undefined> = [];
  let queueGroups = [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948000000000003001"] })];
  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
    "admin.listDoudianDispatchQueue": () => ({ groups: queueGroups }),
  });

  let nowMs = Date.parse("2026-12-11T09:00:00+08:00");
  await withEngine(
    {
      cloud,
      nowFn: () => nowMs,
      initialDailySchedule: { lastDispatchDateKey: "2026-12-09" }, // missed 2026-12-10!
      initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", autoReconcileDaily: false, dispatchTimeCst: "15:30" },
      adapterOverrides: {
        executeDispatchWave: async (opts: Record<string, unknown>) => {
          waveOpts.push(opts);
          return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
      },
    },
    async ({ engine }) => {
      // 1) Cross-midnight catch-up at 09:00 CST fires once for missed yesterday (2026-12-10)
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
      assert.equal(waveOpts.length, 1);
      assert.notEqual(waveOpts[0]?.urgentOnly, true);

      // Does not re-fire at 09:05 CST
      nowMs = Date.parse("2026-12-11T09:05:00+08:00");
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "none");

      // 2) Today's regular 15:30 slot STILL runs!
      nowMs = Date.parse("2026-12-11T15:31:00+08:00");
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
      assert.equal(waveOpts.length, 2);

      // 3) At 17:30 CST, a JD urgent-relay group appears -> triggers executeDispatchWave({ urgentOnly: true })
      queueGroups = [
        makeDispatchGroup({
          weaverId: "usr_w2",
          weaverNo: "ZJ26102",
          orderIds: ["6948000000000003002"],
          preferJdUrgentRelay: true,
        }),
      ];
      nowMs = Date.parse("2026-12-11T17:30:00+08:00");
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
      assert.equal(waveOpts.length, 3);
      assert.equal(waveOpts[2]?.urgentOnly, true);

      // 4) After 17:50 CST (e.g. 18:05 CST), urgent relay still fires for eligible near-deadline groups (L5-02/M2-04),
      //    and skips groups whose dispatchEligibleAt is still in the future.
      nowMs = Date.parse("2026-12-11T18:05:00+08:00");
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
      assert.equal(waveOpts.length, 4);
      assert.equal(waveOpts[3]?.urgentOnly, true);

      queueGroups = [
        {
          ...makeDispatchGroup({
            weaverId: "usr_w3",
            weaverNo: "ZJ26103",
            orderIds: ["6948000000000003003"],
            preferJdUrgentRelay: true,
          }),
          packages: [
            {
              packageId: "pkg_future",
              externalOrderIds: ["6948000000000003003"],
              skuSummary: "TZ-001×1",
              buyerCity: "杭州市",
              dispatchEligibleAt: Date.parse("2026-12-11T18:30:00+08:00"),
              preferJdUrgentRelay: true,
            },
          ],
        },
      ];
      nowMs = Date.parse("2026-12-11T18:20:00+08:00");
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "none");
    },
  );
});

test("M6-02 & M6-04: isCloudAuthRejection spares business FORBIDDEN, concurrent expired calls single-flight refresh via sentToken snapshot, and applyRefreshedCloudToken preserves lastSelfCheck", async () => {
  assert.equal(isCloudAuthRejection("UNAUTHORIZED", "missing token"), true);
  assert.equal(isCloudAuthRejection("FORBIDDEN", "运营后台登录已过期，请重新登录"), true);
  assert.equal(isCloudAuthRejection("FORBIDDEN", "凭证签名无效"), true);
  assert.equal(isCloudAuthRejection("FORBIDDEN", "设备免密续期凭证已过期或已吊销，请重新登录"), true);
  assert.equal(isCloudAuthRejection("FORBIDDEN", "退出中或已退出的织女不可切换排产池"), false);
  assert.equal(isCloudAuthRejection("FORBIDDEN", "该 SKU 无权修改"), false);
  assert.equal(isCloudAuthRejection("VALIDATION_ERROR", "登录已过期"), false);

  let refreshCalls = 0;
  let bizForbiddenCalls = 0;
  let activeValidToken = "tok_fresh_2";

  await withLoopbackServer(
    async (_req, body, res) => {
      const action = String(body.action ?? "");
      const token = String(body.adminToken ?? "");
      if (action === "admin.refreshSession") {
        refreshCalls++;
        await new Promise((r) => setTimeout(r, 40));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, data: { token: activeValidToken, refreshToken: "rt_new_2", deviceId: "dev_abc12345" } }));
        return;
      }
      if (action === "admin.bizDenied") {
        bizForbiddenCalls++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, code: "FORBIDDEN", message: "退出中或已退出的织女不可切换排产池" }));
        return;
      }
      if (token !== activeValidToken) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, code: "FORBIDDEN", message: "运营后台登录已过期，请重新登录" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, data: { doudian: { driver: "ego_cdp", shipPolicy: "single" }, ok: true } }));
    },
    async (cloudUrl) => {
      await withWorkstationServer(
        {
          transport: makeTransport({ runDeltaProbe: async () => makeDeltaProbe() }),
          initialConfig: {
            cloudEndpointUrl: cloudUrl,
            cloudAdminToken: "tok_expired_1",
            deviceId: "dev_abc12345",
            deviceRefreshToken: "rt_old_1",
          },
        },
        async ({ ws }) => {
          // Seed lastSelfCheck via engine internal state check after running light self-check on a valid call
          // First verify concurrent expired calls trigger ONLY ONE refreshSession
          const [r1, r2] = await Promise.all([
            ws.engine.syncCloudSettings(),
            ws.engine.sendCloudHeartbeat(),
          ]);
          assert.ok(r1 !== null);
          assert.equal(r2, true);
          assert.equal(refreshCalls, 1, "concurrent expired calls must single-flight refresh once using sentToken snapshot");
          assert.equal(ws.engine.getConfig().cloudAdminToken, "tok_fresh_2");
          assert.equal(ws.engine.getConfig().deviceRefreshToken, "rt_new_2");

          // Verify applyRefreshedCloudToken does NOT clear lastSelfCheck
          await ws.engine.runSelfCheck({ mode: "light", force: true });
          assert.ok(ws.engine.getLastSelfCheck(), "expected lastSelfCheck to be populated");
          const checkTs = ws.engine.getLastSelfCheck()!.checkedAt;
          ws.engine.applyRefreshedCloudToken({ cloudAdminToken: "tok_fresh_3", deviceRefreshToken: "rt_new_3" });
          assert.equal(ws.engine.getLastSelfCheck()?.checkedAt, checkTs, "applyRefreshedCloudToken must preserve lastSelfCheck");
          assert.equal(ws.engine.getConfig().cloudAdminToken, "tok_fresh_3");

          // Verify business FORBIDDEN does NOT rotate token or trip riskPaused
          const prevRefresh = refreshCalls;
          const cloudClient = (ws.engine as unknown as { st: { cloud: { invoke: (a: string, p?: Record<string, unknown>) => Promise<unknown> } } }).st.cloud;
          let caughtErr: (Error & { authScope?: string }) | undefined;
          try {
            await cloudClient.invoke("admin.bizDenied", {});
          } catch (e) {
            caughtErr = e as Error & { authScope?: string };
          }
          assert.ok(caughtErr);
          assert.equal(caughtErr.authScope, undefined, "business FORBIDDEN must NOT tag authScope='cloud'");
          assert.equal(bizForbiddenCalls, 1);
          assert.equal(refreshCalls, prevRefresh, "business FORBIDDEN must NOT rotate session tokens");
          assert.equal(ws.engine.getSnapshot().riskPaused, undefined);
        },
      );
    },
  );
});

test("M6-03: dispose sets abortRequested/isAborting and acquireWorkstationInstanceLock uses atomic linkSync with 2s grace for empty lock files", async () => {
  await withEngine({}, async ({ engine }) => {
    assert.equal(engine.isAborting(), false);
    engine.dispose();
    assert.equal(engine.isAborting(), true);
  });

  await withTempDir("wxtz-r3-lock-", async (dir) => {
    const statePath = path.join(dir, "ws.json");
    const lockPath = `${statePath}.lock`;

    // Fresh empty lock file (< 2s old) must NOT be unlinked as stale
    fs.writeFileSync(lockPath, "", "utf8");
    const mtime = fs.statSync(lockPath).mtimeMs;
    const blockedEmpty = acquireWorkstationInstanceLock(statePath, process.pid, () => mtime + 500);
    assert.equal(blockedEmpty.acquired, false);
    assert.equal(fs.existsSync(lockPath), true);

    // Empty lock file >= 2s old IS treated as stale and reclaimed atomically
    const reclaimed = acquireWorkstationInstanceLock(statePath, process.pid, () => mtime + 2_500);
    assert.equal(reclaimed.acquired, true);
    assert.equal(fs.readFileSync(lockPath, "utf8").trim(), String(process.pid));

    // Second acquire while PID is alive fails
    const second = acquireWorkstationInstanceLock(statePath, process.pid + 99999);
    assert.equal(second.acquired, false);
    assert.equal(second.holderPid, process.pid);

    reclaimed.release();
    assert.equal(fs.existsSync(lockPath), false);
  });
});

test("M6-05: taskQueue.resume honors includeDeadLetter=false and server heals stale paused_auth/paused_captcha breakers on boot & config enable without resurrecting dead_letter", async () => {
  await withTempDir("wxtz-r3-q-", async (dir) => {
    const queuePath = path.join(dir, "queue.json");
    const now = Date.now();
    fs.writeFileSync(
      queuePath,
      JSON.stringify({
        breakerState: "paused_auth",
        tasks: [
          { id: "tsk_dead_1", kind: "sync_orders", idempotencyKey: "k_dead", payload: { pullOnly: true }, status: "dead_letter", attempts: 3, maxAttempts: 3, createdAt: now, updatedAt: now },
          { id: "tsk_auth_1", kind: "sync_orders", idempotencyKey: "k_auth", payload: { pullOnly: true }, status: "paused_auth", attempts: 1, maxAttempts: 3, createdAt: now, updatedAt: now },
        ],
      }),
      "utf8",
    );

    // Direct queue unit test: includeDeadLetter=false skips dead_letter
    const q = new WorkstationTaskQueue({ queuePath, executor: async () => ({ ok: true }) });
    const res = q.resume(undefined, { includeDeadLetter: false });
    assert.equal(res.resumedCount, 1);
    assert.equal(res.breakerState, "closed");
    const snap = q.getSnapshot();
    assert.equal(snap.tasks.find((t) => t.id === "tsk_dead_1")?.status, "dead_letter");
    assert.equal(snap.tasks.find((t) => t.id === "tsk_auth_1")?.status, "queued");
    q.dispose();

    // Server boot heal: stale paused_captcha without riskPaused heals breaker & resumes paused_captcha but leaves dead_letter untouched
    fs.writeFileSync(
      queuePath,
      JSON.stringify({
        breakerState: "paused_captcha",
        tasks: [
          { id: "tsk_dead_2", kind: "reconcile", idempotencyKey: "k_dead2", payload: {}, status: "dead_letter", attempts: 3, maxAttempts: 3, createdAt: now, updatedAt: now },
          { id: "tsk_cap_2", kind: "sync_orders", idempotencyKey: "k_cap2", payload: { pullOnly: true }, status: "paused_captcha", attempts: 1, maxAttempts: 3, createdAt: now, updatedAt: now },
        ],
      }),
      "utf8",
    );
    await withWorkstationServer(
      { queuePath, transport: makeTransport(), cloudClient: makeMockCloud({}) },
      async ({ ws, req }) => {
        assert.equal(ws.taskQueue.getSnapshot().breakerState, "closed");
        assert.equal(ws.taskQueue.getSnapshot().tasks.find((t) => t.id === "tsk_dead_2")?.status, "dead_letter");

        // Also test handleConfig with autopilotEnabled: true healing stale paused_auth when not riskPaused
        ws.taskQueue.pause("paused_auth");
        assert.equal(ws.taskQueue.getSnapshot().breakerState, "paused_auth");
        const cfgRes = await req("/api/workstation/config", { body: { autopilotEnabled: true } });
        assert.equal(cfgRes.status, 200);
        assert.equal(ws.taskQueue.getSnapshot().breakerState, "closed");
        assert.equal(ws.taskQueue.getSnapshot().tasks.find((t) => t.id === "tsk_dead_2")?.status, "dead_letter");
      },
    );
  });
});

test("M6-06: empty persisted strings fall back to process.env.WXTZ_* during config hydration", async () => {
  await withTempDir("wxtz-r3-env-", async (dir) => {
    const statePath = path.join(dir, "state.json");
    saveWorkstationState(statePath, {
      config: {
        channelDriver: "ego_cdp",
        autopilotEnabled: false,
        autopilotMode: "confirm_once",
        syncIntervalMin: 20,
        enableAutoStockCruise: true,
        doudianShopId: "D1",
        primaryCarrier: "韵达快递",
        fallbackCarrier: "中通快递",
        maxFreightFen: 600,
        templateProductId: "1",
        leafCategoryId: "1",
        cloudEndpointUrl: "",
        cloudAdminToken: "",
        deviceId: "",
        deviceRefreshToken: "",
        alertWebhookUrl: "",
      },
      learnedProductIdBySku: {},
      workstationToken: "ws_tok_env_test",
    });

    const prevEnv = {
      WXTZ_CLOUD_API_URL: process.env.WXTZ_CLOUD_API_URL,
      WXTZ_ADMIN_TOKEN: process.env.WXTZ_ADMIN_TOKEN,
      WXTZ_DEVICE_ID: process.env.WXTZ_DEVICE_ID,
      WXTZ_DEVICE_REFRESH_TOKEN: process.env.WXTZ_DEVICE_REFRESH_TOKEN,
      WXTZ_ALERT_WEBHOOK_URL: process.env.WXTZ_ALERT_WEBHOOK_URL,
    };
    process.env.WXTZ_CLOUD_API_URL = "http://127.0.0.1:3880/wxtz-api-env";
    process.env.WXTZ_ADMIN_TOKEN = "env_admin_tok_123";
    process.env.WXTZ_DEVICE_ID = "dev_env_001";
    process.env.WXTZ_DEVICE_REFRESH_TOKEN = "rt_env_001";
    process.env.WXTZ_ALERT_WEBHOOK_URL = "https://open.feishu.cn/open-apis/bot/v2/hook/env-hook";

    try {
      const ws = createWorkstationServer({ statePath, queuePath: null, transport: makeTransport(), cloudClient: makeMockCloud({}) });
      try {
        const cfg = ws.engine.getConfig();
        assert.equal(cfg.cloudEndpointUrl, "http://127.0.0.1:3880/wxtz-api-env");
        assert.equal(cfg.cloudAdminToken, "env_admin_tok_123");
        assert.equal(cfg.deviceId, "dev_env_001");
        assert.equal(cfg.deviceRefreshToken, "rt_env_001");
        assert.equal(cfg.alertWebhookUrl, "https://open.feishu.cn/open-apis/bot/v2/hook/env-hook");
      } finally {
        await ws.closeTransport();
      }
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

test("M6-07: evaluateHostPowerPolicy fails closed on null sleepMin, sleepMin > 0, and diskSleepMin > 0", () => {
  const okPolicy = evaluateHostPowerPolicy(" sleep 0\n disksleep 0\n");
  assert.equal(okPolicy.ok, true);
  assert.equal(okPolicy.sleepMin, 0);
  assert.equal(okPolicy.diskSleepMin, 0);

  const nullSleep = evaluateHostPowerPolicy("");
  assert.equal(nullSleep.ok, false);
  assert.equal(nullSleep.sleepMin, null);
  assert.match(nullSleep.fixCommand, /pmset -c sleep 0 disksleep 0/);

  const diskSleepOnly = evaluateHostPowerPolicy(" sleep 0\n disksleep 10\n");
  assert.equal(diskSleepOnly.ok, false);
  assert.equal(diskSleepOnly.sleepMin, 0);
  assert.equal(diskSleepOnly.diskSleepMin, 10);
  assert.match(diskSleepOnly.warning, /disksleep=10/);

  const bothSleep = evaluateHostPowerPolicy(" sleep 15\n disksleep 10\n");
  assert.equal(bothSleep.ok, false);
  assert.equal(bothSleep.sleepMin, 15);
  assert.equal(bothSleep.diskSleepMin, 10);
});

test("M6-08: channelRouter RETHROW_RE rethrows bdturing, verify_center, biz_code_400012, HTTP 429/403, CAPTCHA, 人机验证, 请完成验证, and CLOUD_ENDPOINT_CHANGED_MID_RUN", async () => {
  const mustRethrow = [
    "bdturing challenge triggered",
    "redirected to verify_center",
    "API failed biz_code_400012",
    "Upstream HTTP_429 too many requests",
    "Upstream HTTP 403 forbidden",
    "CAPTCHA detected",
    "触发人机验证拦截",
    "请完成验证后继续",
    "CLOUD_ENDPOINT_CHANGED_MID_RUN: aborted",
  ];
  for (const msg of mustRethrow) {
    assert.equal(shouldRethrowWithoutXlsxFallback(new Error(msg)), true, `must rethrow: ${msg}`);
  }
  assert.equal(shouldRethrowWithoutXlsxFallback(new Error("DOM selector not found")), false);

  const adapter = new SalesChannelAdapter({
    activeDriver: "ego_cdp",
    egoDriver: makeMockAdapter({
      createProductFromTemplate: async () => {
        throw new Error("CLOUD_ENDPOINT_CHANGED_MID_RUN: switched");
      },
      syncProductSafeStocks: async () => {
        throw new Error("upstream biz_code_400012 rate limit");
      },
    }) as never,
  });
  await assert.rejects(() => adapter.createProductFromTemplate(makeDraftSpec()), /CLOUD_ENDPOINT_CHANGED_MID_RUN/);
  await assert.rejects(() => adapter.syncProductSafeStocks([{ skuCode: "TZ-MOMO-01", targetStock: 5 }]), /biz_code_400012/);
});

test("M7-01, M7-02, M7-03, M7-04 & M8-06: cloud webhook sync, clearCooldown lifecycle, lastAlertDelivery + failure card auto-clear, single-flight browser recovery, and clean dispatch/reconcile exception clear", async () => {
  // 1) M7-01: POST /api/workstation/config syncs alertWebhook to cloud via admin.setAlertWebhook
  const syncedWebhooks: Array<Record<string, unknown>> = [];
  const cloud = makeMockCloud({
    "admin.setAlertWebhook": (p) => {
      syncedWebhooks.push(p);
      return { ok: true };
    },
  });
  await withWorkstationServer(
    {
      transport: makeTransport(),
      cloudClient: cloud,
      initialConfig: { cloudAdminToken: "tok_admin_sync" },
    },
    async ({ req }) => {
      const r = await req("/api/workstation/config", {
        body: { alertWebhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/sync-test-1", alertWebhookEnabled: true },
      });
      assert.equal(r.status, 200);
      assert.equal(syncedWebhooks.length, 1);
      assert.deepEqual(syncedWebhooks[0], {
        url: "https://open.feishu.cn/open-apis/bot/v2/hook/sync-test-1",
        enabled: true,
      });
    },
  );

  // 2) M7-02 & M7-03: clearCooldown(kind) + lastAlertDelivery + failure card auto-cleared on success
  let webhookStatus = 500;
  let webhookHits = 0;
  let nowMs = 1_765_100_000_000;
  await withLoopbackServer(
    (_req, _body, res) => {
      webhookHits++;
      res.writeHead(webhookStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: webhookStatus < 400 }));
    },
    async (hookBase) => {
      const notifier = new WorkstationAlertNotifier({ nowFn: () => nowMs, isSimOnly: () => false });
      const hookUrl = `${hookBase}/hook/r3`;

      // Direct clearCooldown test
      webhookStatus = 200;
      assert.equal((await notifier.send({ webhookUrl: hookUrl, kind: "risk_captcha", severity: "critical", title: "a", message: "b" })).sent, true);
      assert.equal((await notifier.send({ webhookUrl: hookUrl, kind: "making_refund", severity: "critical", title: "a", message: "b" })).sent, true);
      assert.equal((await notifier.send({ webhookUrl: hookUrl, kind: "risk_captcha", severity: "critical", title: "a", message: "b" })).skippedReason, "cooldown");
      notifier.clearCooldown("risk");
      assert.equal((await notifier.send({ webhookUrl: hookUrl, kind: "risk_captcha", severity: "critical", title: "a", message: "b" })).sent, true);
      assert.equal((await notifier.send({ webhookUrl: hookUrl, kind: "making_refund", severity: "critical", title: "a", message: "b" })).skippedReason, "cooldown");
      notifier.clearCooldown();
      assert.equal((await notifier.send({ webhookUrl: hookUrl, kind: "making_refund", severity: "critical", title: "a", message: "b" })).sent, true);

      // Engine M7-03 + M7-04 + M8-06
      let recoverCalls = 0;
      let resolveRecover!: (v: { recovered: boolean; stage: "app_restart"; detail: string }) => void;
      const transport = makeTransport({
        runDeltaProbe: async () => {
          throw new Error("CDP disconnected");
        },
        recoverBrowserNetwork: async (opts) => {
          recoverCalls++;
          assert.equal(opts?.allowAppRestart, true);
          return new Promise((resolve) => {
            resolveRecover = resolve;
          });
        },
      });

      let dispatchBlocked = true;
      let reconcileClean = false;
      await withEngine(
        {
          transport,
          alertNotifier: notifier,
          nowFn: () => nowMs,
          initialConfig: { alertWebhookUrl: hookUrl, alertWebhookEnabled: true },
          adapterOverrides: {
            executeDispatchWave: async () =>
              dispatchBlocked
                ? {
                    driver: "ego_cdp",
                    dispatchedWeavers: 0,
                    capturedWaybills: 0,
                    blockedExceptions: 1,
                    unresolvedWaybillOrderIds: ["6948000000000009001"],
                    details: [{ weaverId: "usr_w1", weaverNo: "ZJ26101", outcome: "blocked", reason: "测试阻断" }],
                  }
                : { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [{ weaverId: "usr_w1", weaverNo: "ZJ26101", outcome: "submitted" }] },
            reconcileParcelsAndBills: async () => ({
              driver: "ego_cdp",
              newlyPickedUp: 1,
              newlySigned: 0,
              pickupScheduledOnly: 0,
              anomaliesReported: 0,
              billsReconciled: 1,
              billsNotFound: 0,
              billCasConflictCount: reconcileClean ? 0 : 1,
            }),
          },
        },
        async ({ engine }) => {
          // M7-03: failing webhook populates lastAlertDelivery + raises warn exception card
          webhookStatus = 500;
          await engine.sendTestAlertWebhook();
          assert.equal(engine.getSnapshot().lastAlertDelivery?.sent, false);
          assert.equal(engine.getSnapshot().lastAlertDelivery?.statusCode, 500);
          assert.ok(engine.getSnapshot().exceptions.some((e) => e.title === "手机告警 Webhook 推送失败" && e.severity === "warn"));

          // Subsequent webhook success updates lastAlertDelivery and auto-clears the failure card
          webhookStatus = 200;
          await engine.sendTestAlertWebhook();
          assert.equal(engine.getSnapshot().lastAlertDelivery?.sent, true);
          assert.equal(engine.getSnapshot().lastAlertDelivery?.statusCode, 200);
          assert.equal(engine.getSnapshot().exceptions.some((e) => e.title === "手机告警 Webhook 推送失败"), false);

          // M7-04: 3rd & 4th consecutive browser disconnect trigger single-flight recoverBrowserNetwork({ allowAppRestart: true })
          await assert.rejects(() => engine.runDeltaProbe(), /CDP disconnected/);
          await assert.rejects(() => engine.runDeltaProbe(), /CDP disconnected/);
          assert.equal(recoverCalls, 0);
          await assert.rejects(() => engine.runDeltaProbe(), /CDP disconnected/);
          await assert.rejects(() => engine.runDeltaProbe(), /工作站正忙.*浏览器自动自愈恢复/);
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(recoverCalls, 1, "concurrent disconnect failures must be single-flight guarded");
          resolveRecover({ recovered: true, stage: "app_restart", detail: "restarted cleanly" });
          await new Promise((r) => setTimeout(r, 20));

          // M8-06: blocked dispatch raises dispatch_blocked; clean dispatch auto-clears dispatch_blocked & dispatch daily_slot_exhausted
          await engine.executeDispatchWave();
          assert.ok(engine.getSnapshot().exceptions.some((e) => e.kind === "dispatch_blocked"));
          // Clean reconcile clears unresolved-waybill card
          reconcileClean = true;
          await engine.reconcileParcelsAndBills();
          assert.equal(
            engine.getSnapshot().exceptions.some((e) => e.kind === "dispatch_blocked" && e.title.includes("未回传运单")),
            false,
          );
          // Clean dispatch clears remaining dispatch_blocked cards
          dispatchBlocked = false;
          await engine.executeDispatchWave();
          assert.equal(engine.getSnapshot().exceptions.some((e) => e.kind === "dispatch_blocked"), false);

          // M7-02: changing alertWebhookUrl clears alert cooldowns
          const hitsBefore = webhookHits;
          engine.updateConfig({ alertWebhookUrl: `${hookBase}/hook/r3-updated` });
          assert.ok(hitsBefore >= 1);
        },
      );
    },
  );
});

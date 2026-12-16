import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { WorkstationExceptionCard } from "../autopilotEngine.ts";
import { batchLookupFulfillmentCards, DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { RiskForensicsStore } from "../ego/riskForensics.ts";
import {
  loadDispatchCheckpoints,
  loadWorkstationState,
  removeDispatchCheckpoint,
  saveWorkstationState,
  upsertDispatchCheckpoint,
  type PersistedDailySlotFailures,
} from "../stateStore.ts";
import {
  makeCaptureByRoute,
  makeDispatchGroup,
  makeGoodSnap,
  makeMockCloud,
  makeOrderJson,
  makeSubmitRes,
  makeTransport,
  withEngine,
  withTempDir,
} from "./_helpers.ts";

void test("RC1-b: batchLookupFulfillmentCards fails closed when batch & single fallback both throw, while preserving empty-object fallback", async () => {
  const failingCloud = makeMockCloud({
    "admin.batchLookupOrderFulfillmentCards": () => {
      throw new Error("CLOUD_DOWN: 502 Bad Gateway");
    },
    "admin.lookupOrderFulfillmentCard": () => {
      throw new Error("CLOUD_DOWN: 502 Bad Gateway");
    },
  });

  await assert.rejects(
    () => batchLookupFulfillmentCards(failingCloud, ["6948000000000002001"]),
    /退单履约状态查询失败.*CLOUD_DOWN: 502 Bad Gateway/,
  );

  const authCloud = makeMockCloud({
    "admin.batchLookupOrderFulfillmentCards": () => ({}),
    "admin.lookupOrderFulfillmentCard": () => {
      throw new Error("[UNAUTHORIZED] token expired");
    },
  });
  await assert.rejects(
    () => batchLookupFulfillmentCards(authCloud, ["6948000000000002002"]),
    /\[UNAUTHORIZED\]/,
  );

  // Unmocked makeMockCloud returns {} without throwing -> still succeeds
  const unmockedCloud = makeMockCloud({});
  const emptyMap = await batchLookupFulfillmentCards(unmockedCloud, ["6948000000000002003"]);
  assert.equal(emptyMap.size, 1);
});

void test("RC3-a: WAL checkpoint isolation by checkpointKey and overlapping targetOrderIds, plus targeted removal", async () => {
  await withTempDir("wxtz-s3-rc3a-", (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");

    // 1. Disjoint unkeyed batches for same weaverId never overwrite each other
    upsertDispatchCheckpoint(walPath, {
      weaverId: "usr_w1",
      weaverNo: "ZJ26108",
      status: "pending_waybill_upload",
      targetOrderIds: ["6948000000000010001"],
      trackingNos: ["YD900000000001"],
      updatedAt: 1_764_200_001_000,
    });
    upsertDispatchCheckpoint(walPath, {
      weaverId: "usr_w1",
      weaverNo: "ZJ26108",
      status: "submitting",
      targetOrderIds: ["6948000000000010002"],
      trackingNos: [],
      updatedAt: 1_764_200_002_000,
    });
    let entries = loadDispatchCheckpoints(walPath);
    assert.equal(entries.length, 2);
    assert.ok(entries.some((e) => e.trackingNos?.includes("YD900000000001")));

    // 2. Partial-failure update on overlapping orderIds updates that batch in place without clobbering sibling
    upsertDispatchCheckpoint(walPath, {
      weaverId: "usr_w1",
      weaverNo: "ZJ26108",
      status: "pending_waybill_upload",
      targetOrderIds: ["6948000000000010002", "6948000000000010003"],
      trackingNos: ["YD900000000002"],
      updatedAt: 1_764_200_003_000,
    });
    entries = loadDispatchCheckpoints(walPath);
    assert.equal(entries.length, 2);
    assert.ok(entries.some((e) => e.trackingNos?.includes("YD900000000001")));
    assert.ok(entries.some((e) => e.trackingNos?.includes("YD900000000002")));

    // 3. Keyed checkpoints for same weaverId coexist and targeted removeDispatchCheckpoint removes only matching key
    upsertDispatchCheckpoint(walPath, {
      checkpointKey: "  reship:pkg_1  ",
      weaverId: "usr_w2",
      weaverNo: "ZJ26109",
      status: "pending_waybill_upload",
      targetOrderIds: ["6948000000000010010"],
      trackingNos: ["ZT1"],
      updatedAt: 1_764_200_004_000,
    });
    upsertDispatchCheckpoint(walPath, {
      checkpointKey: "reship:pkg_2",
      weaverId: "usr_w2",
      weaverNo: "ZJ26109",
      status: "submitting",
      targetOrderIds: ["6948000000000010011"],
      updatedAt: 1_764_200_005_000,
    });
    entries = loadDispatchCheckpoints(walPath).filter((e) => e.weaverId === "usr_w2");
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.checkpointKey, "reship:pkg_1");

    assert.equal(removeDispatchCheckpoint(walPath, "usr_w2", { checkpointKey: "reship:pkg_2" }), true);
    entries = loadDispatchCheckpoints(walPath).filter((e) => e.weaverId === "usr_w2");
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.checkpointKey, "reship:pkg_1");

    // 4. Omitting checkpointKey removes all pending entries for weaverId
    assert.equal(removeDispatchCheckpoint(walPath, "usr_w1"), true);
    assert.equal(loadDispatchCheckpoints(walPath).filter((e) => e.weaverId === "usr_w1").length, 0);
  });
});

void test("RC3-b: critical exception cards survive >30 warn flood and real WAL disk state blocks catchup/urgent dispatch", async () => {
  await withTempDir("wxtz-s3-rc3b-", async (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");
    upsertDispatchCheckpoint(walPath, {
      weaverId: "usr_w1",
      weaverNo: "ZJ26108",
      status: "submitting",
      targetOrderIds: ["6948000000000010099"],
      updatedAt: 1_764_200_000_000,
    });

    let queueLookups = 0;
    const cloud = makeMockCloud({
      "admin.workstationHeartbeat": () => ({ ok: true }),
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
      "admin.listDoudianDispatchQueue": () => {
        queueLookups++;
        return { groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26108" })] };
      },
    });
    const egoDriver = new DoudianEgoCdpDriver({
      transport: makeTransport(),
      cloud,
      dispatchCheckpointPath: walPath,
    });
    assert.equal(egoDriver.hasPendingDispatchCheckpoint(), true);

    const nowMs = Date.parse("2026-12-11T10:00:00+08:00");
    await withEngine(
      {
        cloud,
        egoDriver,
        nowFn: () => nowMs,
        initialConfig: {
          cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api",
          cloudAdminToken: "tok_test",
          autopilotEnabled: true,
          autopilotMode: "full_auto",
          autoReconcileDaily: false,
        },
        initialDailySchedule: { lastDispatchDateKey: "2026-12-09" },
      },
      async ({ engine }) => {
        // Even with ZERO dispatch_wal_stuck card in memory, real WAL file blocks catchup/urgent queue lookup
        const tickRes = await engine.tickDailySchedule(nowMs);
        assert.equal(tickRes.triggered, "none");
        assert.equal(queueLookups, 0, "disk WAL submitting checkpoint must block catchup/urgent dispatch");

        const internals = engine as unknown as {
          pushException: (item: Omit<WorkstationExceptionCard, "id" | "createdAt">) => void;
        };
        internals.pushException({
          kind: "dispatch_wal_stuck",
          severity: "critical",
          title: "发件 WAL 检查点待核销（ZJ26108）",
          detail: "存在未闭环 submitting WAL 检查点",
          weaverId: "usr_w1",
          weaverNo: "ZJ26108",
        });
        for (let i = 1; i <= 35; i++) {
          internals.pushException({
            kind: "system_error",
            severity: "warn",
            title: `普通告警 #${i}`,
            detail: `详情 #${i}`,
          });
        }
        const snap = engine.getSnapshot();
        assert.equal(snap.exceptions.length, 30);
        assert.equal(snap.exceptions.some((e) => e.kind === "dispatch_wal_stuck"), true);
      },
    );
  });
});

void test("RC4-a: scanCsvHotFolder runs under exclusive lock, blocks concurrent dispatch, coalesces duplicate scans, and stays re-entrant", async () => {
  await withTempDir("wxtz-s3-rc4a-", async (hotDir) => {
    const orderCsv = [
      "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
      "6948000000000020001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001",
    ].join("\r\n");
    const refundCsv = [
      "\uFEFF子订单编号,售后状态,售后原因",
      "6948000000000020002,待商家同意退款,不想要了",
    ].join("\r\n");
    fs.writeFileSync(path.join(hotDir, "orders_lock_test.csv"), orderCsv, "utf8");
    fs.writeFileSync(path.join(hotDir, "aftersales_lock_test.csv"), refundCsv, "utf8");

    let releaseCloud!: () => void;
    let enteredCloud!: () => void;
    const cloudEntered = new Promise<void>((r) => { enteredCloud = r; });
    const cloudGate = new Promise<void>((r) => { releaseCloud = r; });
    let commitCalls = 0;

    const cloud = makeMockCloud({
      "admin.commitDouyinCsv": async () => {
        commitCalls++;
        enteredCloud();
        await cloudGate;
        return { createdPackages: 1, mergedOrders: 0, cancelledPreMake: 0, cancelPickupPendingPackageIds: [] };
      },
      "admin.overview": () => ({ aftersaleCases: [] }),
    });

    await withEngine(
      {
        cloud,
        initialConfig: {
          cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api",
          cloudAdminToken: "tok_test",
          csvHotFolderDir: hotDir,
          autopilotEnabled: false,
        },
      },
      async ({ engine }) => {
        const p1 = engine.scanCsvHotFolder();
        try {
          await cloudEntered;
          assert.equal(engine.isRunning(), true);
          // Concurrent dispatch must be rejected as busy
          await assert.rejects(() => engine.executeDispatchWave(), /工作站正忙/);
          // Concurrent scanCsvHotFolder coalesces onto in-flight scan
          const p2 = engine.scanCsvHotFolder();
          releaseCloud();
          const [r1, r2] = await Promise.all([p1, p2]);
          assert.equal(r1.committedOrders, 1);
          assert.equal(r2.committedOrders, 1);
          // Single scan commits 2 CSVs (aftersales + orders); coalesced p2 triggers 0 extra commits
          assert.equal(commitCalls, 2);
        } finally {
          releaseCloud();
          await p1.catch(() => {});
        }
        assert.equal(engine.isRunning(), false);
      },
    );
  });
});

void test("rememberSkuProductIds retries after transient cloud bind error and rethrows on CLOUD_AUTH_EXPIRED", async () => {
  let bindAttempts = 0;
  let bindBehavior: "transient" | "ok" | "auth" = "transient";
  const learnedSnapshots: Array<Record<string, string>> = [];

  const cloud = makeMockCloud({
    "admin.bindStyleDoudianProduct": () => {
      bindAttempts++;
      if (bindBehavior === "transient") throw new Error("502 Bad Gateway");
      if (bindBehavior === "auth") throw new Error("[UNAUTHORIZED] 管理员令牌已过期");
      return { ok: true };
    },
    "admin.commitDouyinBatch": () => ({ createdPackages: 1, mergedOrders: 0, cancelledPreMake: 0, cancelPickupPendingPackageIds: [] }),
  });

  const transport = makeTransport({
    capturePassiveJson: makeCaptureByRoute({
      orders: {
        code: 0,
        data: [
          makeOrderJson("6948000000000030001", "TZ-RETRY-01", {
            product_item: [{ merchant_sku_code: "TZ-RETRY-01", product_id: "370000001", combo_num: 1, pay_amount: 5800 }],
          }),
        ],
      },
      aftersales: { data: { items: [] } },
    }),
  });

  const driver = new DoudianEgoCdpDriver({
    transport,
    cloud,
    onLearnedProductIds: (m) => learnedSnapshots.push({ ...m }),
  });

  // 1st pull: cloud bind fails transiently -> NOT cached, onLearnedProductIds NOT called
  await driver.pullOrdersAndAftersales({ forceFull: true });
  assert.equal(bindAttempts, 1);
  assert.deepEqual(driver.getLearnedProductIds(), {});
  assert.equal(learnedSnapshots.length, 0);

  // 2nd pull: cloud bind succeeds -> retries, caches, and persists
  bindBehavior = "ok";
  await driver.pullOrdersAndAftersales({ forceFull: true });
  assert.equal(bindAttempts, 2);
  assert.deepEqual(driver.getLearnedProductIds(), { "TZ-RETRY-01": "370000001" });
  assert.equal(learnedSnapshots.length, 1);

  // 3rd pull with a new SKU and CLOUD_AUTH_EXPIRED -> rethrows!
  bindBehavior = "auth";
  const driverAuth = new DoudianEgoCdpDriver({ transport, cloud });
  await assert.rejects(() => driverAuth.pullOrdersAndAftersales({ forceFull: true }), /\[UNAUTHORIZED\]/);
  assert.deepEqual(driverAuth.getLearnedProductIds(), {});
});

void test("executeAutoReshipTasks: recordCancelOnly surfaces cloud error, isolates WAL keys, and removes WAL when cancelled after cloud rejection", async () => {
  await withTempDir("wxtz-s3-reship-", async (dir) => {
    const walPath = path.join(dir, "wal.json");
    let cancelOnlyMode: "fail" | "auth" = "fail";
    let recordReshipCalls = 0;

    // Case 1: recordCancelOnly fails transiently -> appended warning in failure reason
    const cloud1 = makeMockCloud({
      "admin.getCopilotStateSnapshot": () => ({
        autoReshipTasks: [
          {
            packageId: "pkg_r_cancel_err",
            weaverId: "usr_w1",
            weaverNo: "ZJ26108",
            doudianAddressAlias: "D1-ZJ26108-林姨",
            externalOrderIds: ["6948000000000040001"],
            trackingNo: "YD_OLD_1",
            failedCarrierCode: "yunda",
          },
        ],
      }),
      "admin.recordAutoReshipCancelOnly": () => {
        if (cancelOnlyMode === "auth") throw new Error("[UNAUTHORIZED] 管理员令牌已过期");
        throw new Error("CLOUD_502_TEMP");
      },
    });
    const transport1 = makeTransport({
      async cancelOnlinePostPickup() {
        return { outcome: "cancelled", detail: "已取消原运单" };
      },
      async executeOnlinePostGroup({ input }) {
        if (input.dryRunReset) {
          const goodSnap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递");
          return { ok: true, firstSnapshot: goodSnap, secondSnapshot: goodSnap, submitted: false, resetDone: true, capturedTrackingNos: [] };
        }
        return {
          ok: false,
          firstSnapshot: makeSubmitRes(input.targetOrderIds, input.weaverNo, []).firstSnapshot,
          submitted: false,
          capturedTrackingNos: [],
          error: "余额不足",
        };
      },
    });
    const driver1 = new DoudianEgoCdpDriver({ transport: transport1, cloud: cloud1, dispatchCheckpointPath: walPath });
    const res1 = await driver1.executeAutoReshipTasks();
    assert.equal(res1.failed, 1);
    assert.match(res1.details[0]?.reason ?? "", /警告：原运单已在抖店取消，但上报云端 recordAutoReshipCancelOnly 失败：CLOUD_502_TEMP/);
    assert.equal(loadDispatchCheckpoints(walPath).length, 0);

    // CLOUD_AUTH_EXPIRED inside recordCancelOnly must rethrow
    cancelOnlyMode = "auth";
    await assert.rejects(() => driver1.executeAutoReshipTasks(), /\[UNAUTHORIZED\]/);

    // Case 2: Two tasks for same weaverId -> task 1 fails on INVALID_STATE_TRANSITION and cancels new pickup -> WAL removed;
    // task 2 hits transient cloud error -> its reship WAL stays intact with checkpointKey "reship:pkg_r_keep"
    const cloud2 = makeMockCloud({
      "admin.getCopilotStateSnapshot": () => ({
        autoReshipTasks: [
          {
            packageId: "pkg_r_reject",
            weaverId: "usr_w1",
            weaverNo: "ZJ26108",
            doudianAddressAlias: "D1-ZJ26108-林姨",
            externalOrderIds: ["6948000000000040011"],
            trackingNo: "YD_OLD_11",
          },
          {
            packageId: "pkg_r_keep",
            weaverId: "usr_w1",
            weaverNo: "ZJ26108",
            doudianAddressAlias: "D1-ZJ26108-林姨",
            externalOrderIds: ["6948000000000040012"],
            trackingNo: "YD_OLD_12",
          },
        ],
      }),
      "admin.recordAutoReship": (p) => {
        recordReshipCalls++;
        if (p.packageId === "pkg_r_reject") throw new Error("INVALID_STATE_TRANSITION: 包裹已取消");
        throw new Error("NETWORK_TIMEOUT");
      },
    });
    let rebookSeq = 0;
    const cancelledTrackings: string[] = [];
    const transport2 = makeTransport({
      async cancelOnlinePostPickup({ trackingNo }) {
        if (trackingNo) cancelledTrackings.push(trackingNo);
        return { outcome: "cancelled", detail: "已取消" };
      },
      async executeOnlinePostGroup({ input, beforeSubmitClick }) {
        if (input.dryRunReset) {
          const goodSnap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递");
          return { ok: true, firstSnapshot: goodSnap, secondSnapshot: goodSnap, submitted: false, resetDone: true, capturedTrackingNos: [] };
        }
        await beforeSubmitClick?.();
        rebookSeq++;
        return makeSubmitRes(input.targetOrderIds, input.weaverNo, [`ZT_NEW_${rebookSeq}`], "中通快递");
      },
    });
    const driver2 = new DoudianEgoCdpDriver({ transport: transport2, cloud: cloud2, dispatchCheckpointPath: walPath });
    const res2 = await driver2.executeAutoReshipTasks();
    assert.equal(recordReshipCalls, 2);
    assert.equal(res2.failed, 2);
    assert.ok(cancelledTrackings.includes("ZT_NEW_1"), "new waybill rejected with INVALID_STATE_TRANSITION must be cancelled");

    const remainingWal = loadDispatchCheckpoints(walPath);
    assert.equal(remainingWal.length, 1, "cancelled reship checkpoint must be removed while sibling checkpoint survives");
    assert.equal(remainingWal[0]?.checkpointKey, "reship:pkg_r_keep");
    assert.deepEqual(remainingWal[0]?.trackingNos, ["ZT_NEW_2"]);
  });
});

void test("Targeted dispatch_blocked cleanup preserves unresolved-waybill and auto-reship cards across clean dispatch wave", async () => {
  let waveMode: "unresolved_and_blocked" | "clean" = "unresolved_and_blocked";
  let reshipResult = {
    attempted: 1,
    reshipped: 0,
    alreadyPickedUp: 0,
    failed: 1,
    details: [{ packageId: "pkg_r1", weaverNo: "ZJ26101", oldTrackingNo: "YD1", outcome: "rebook_failed" as const, reason: "余额不足" }],
  };

  const egoDriver = new DoudianEgoCdpDriver({ transport: makeTransport() });
  (egoDriver as unknown as { executeAutoReshipTasks: () => Promise<typeof reshipResult> }).executeAutoReshipTasks = async () => reshipResult;

  await withEngine(
    {
      egoDriver,
      nowFn: () => Date.parse("2026-12-14T14:00:00+08:00"),
      initialConfig: { autopilotMode: "full_auto", channelDriver: "ego_cdp", enableAutoStockCruise: false },
      adapterOverrides: {
        async executeDispatchWave() {
          if (waveMode === "unresolved_and_blocked") {
            return {
              driver: "ego_cdp",
              dispatchedWeavers: 1,
              capturedWaybills: 0,
              blockedExceptions: 1,
              unresolvedWaybillOrderIds: ["6948000000000050001"],
              details: [{ weaverId: "usr_blk", weaverNo: "ZJ26102", outcome: "blocked", reason: "地址未同步" }],
            };
          }
          return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
      },
    },
    async ({ engine }) => {
      await engine.executeDispatchWave();
      const ex1 = engine.getSnapshot().exceptions;
      assert.ok(ex1.some((e) => e.kind === "dispatch_blocked" && e.title.includes("未回传运单")));
      assert.ok(ex1.some((e) => e.kind === "dispatch_blocked" && e.sourcePhase === "auto_reship"));
      assert.ok(ex1.some((e) => e.kind === "dispatch_blocked" && e.weaverId === "usr_blk"));

      // Clean dispatch wave with attempted=0 auto-reship: clears normal dispatch_blocked,
      // but MUST preserve unresolved-waybill AND auto-reship failure cards!
      waveMode = "clean";
      reshipResult = { attempted: 0, reshipped: 0, alreadyPickedUp: 0, failed: 0, details: [] };
      await engine.executeDispatchWave();
      const ex2 = engine.getSnapshot().exceptions;
      assert.equal(ex2.some((e) => e.kind === "dispatch_blocked" && e.weaverId === "usr_blk"), false, "normal dispatch_blocked should clear");
      assert.equal(ex2.some((e) => e.kind === "dispatch_blocked" && e.title.includes("未回传运单")), true, "unresolved-waybill card must survive clean wave");
      assert.equal(ex2.some((e) => e.kind === "dispatch_blocked" && e.sourcePhase === "auto_reship"), true, "auto_reship card must survive when attempted===0");

      // Auto-reship succeeds on attempted > 0 -> clears auto_reship card, still keeps unresolved-waybill card
      reshipResult = {
        attempted: 1,
        reshipped: 1,
        alreadyPickedUp: 0,
        failed: 0,
        details: [{ packageId: "pkg_r1", weaverNo: "ZJ26101", oldTrackingNo: "YD1", outcome: "rebook_failed", reason: "" }],
      };
      await engine.executeDispatchWave();
      const ex3 = engine.getSnapshot().exceptions;
      assert.equal(ex3.some((e) => e.kind === "dispatch_blocked" && e.sourcePhase === "auto_reship"), false);
      assert.equal(ex3.some((e) => e.kind === "dispatch_blocked" && e.title.includes("未回传运单")), true);
    },
  );
});

void test("Daily slot failure counts persist across workstation state save/load and engine restarts", async () => {
  await withTempDir("wxtz-s3-slotfail-", async (dir) => {
    const statePath = path.join(dir, "state.json");
    let nowMs = Date.parse("2026-12-11T15:31:00+08:00");
    let latestSlotFailures: PersistedDailySlotFailures = {};
    let waveRuns = 0;

    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
    });

    // Instance 1: 2 failures recorded & persisted
    await withEngine(
      {
        cloud,
        nowFn: () => nowMs,
        initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", autoReconcileDaily: false },
        onDailySlotFailuresPersist: (f) => {
          latestSlotFailures = f;
          saveWorkstationState(statePath, {
            dailySlotFailures: f,
            envSlots: { local: { dailySlotFailures: f } },
          });
        },
        adapterOverrides: {
          async executeDispatchWave() {
            waveRuns++;
            return { driver: "ego_cdp", dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 1, haltedEarly: true, details: [] };
          },
        },
      },
      async ({ engine }) => {
        assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
        assert.equal(latestSlotFailures.dispatch?.failures, 1);
        nowMs += 5 * 60_000 + 1000;
        assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
        assert.equal(latestSlotFailures.dispatch?.failures, 2);
      },
    );

    const reloaded = loadWorkstationState(statePath);
    assert.equal(reloaded.dailySlotFailures?.dispatch?.failures, 2);
    assert.equal(reloaded.envSlots?.local?.dailySlotFailures?.dispatch?.failures, 2);

    // Instance 2 (after restart): respects hydrated backoff & exhausts on 3rd failure (instead of resetting to 0)
    await withEngine(
      {
        cloud,
        nowFn: () => nowMs,
        initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", autoReconcileDaily: false },
        initialDailySlotFailures: reloaded.dailySlotFailures,
        onDailySlotFailuresPersist: (f) => {
          latestSlotFailures = f;
        },
        adapterOverrides: {
          async executeDispatchWave() {
            waveRuns++;
            return { driver: "ego_cdp", dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 1, haltedEarly: true, details: [] };
          },
        },
      },
      async ({ engine }) => {
        // Still inside 15m backoff window from failure #2
        assert.equal((await engine.tickDailySchedule(nowMs + 60_000)).triggered, "none");
        assert.equal(waveRuns, 2);

        // Advance past 15m -> 3rd failure exhausts the daily slot
        nowMs += 15 * 60_000 + 1000;
        assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "dispatch");
        assert.equal(waveRuns, 3);
        assert.equal(latestSlotFailures.dispatch?.failures, 3);

        // Even after 31m, exhausted slot does NOT run again on same day
        nowMs += 31 * 60_000;
        assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "none");
        assert.equal(waveRuns, 3);

        // resetEnvironmentTransientState clears persisted dailySlotFailures
        engine.resetEnvironmentTransientState("local");
        assert.equal(latestSlotFailures.dispatch, undefined);
      },
    );
  });
});

void test("runSelfCheck under manualOnly riskPaused skips live browser probe, avoids duplicate forensic incidents, and never clears risk cards", async () => {
  await withTempDir("wxtz-s3-selfcheck-", async (dir) => {
    const forensics = new RiskForensicsStore({ incidentsDir: path.join(dir, "incidents") });
    let browserProbeCalls = 0;

    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
      "admin.systemHealthCheck": () => ({ status: "green", checks: {} }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
    });

    const egoDriver = new DoudianEgoCdpDriver({ transport: makeTransport(), cloud });
    egoDriver.probeSessionAndAddressBook = async () => {
      browserProbeCalls++;
      return {
        pageUrl: "https://fxg.jinritemai.com/ffa/mshop/address-list",
        finalUrl: "https://fxg.jinritemai.com/ffa/mshop/address-list",
        authRedirected: false,
        captchaDetected: false,
        addressBook: { normalAddressCount: 5, addAddressBlockedToday: false, addresses: [] },
      };
    };

    await withEngine(
      {
        cloud,
        egoDriver,
        forensics,
        initialConfig: {
          cloudAdminToken: "tok_test",
          channelDriver: "ego_cdp",
          autopilotEnabled: false,
        },
        initialRiskPaused: {
          kind: "captcha",
          source: "doudian",
          reason: "导出中心短信验证",
          pausedAt: Date.now() - 10_000,
          manualOnly: true,
        },
      },
      async ({ engine }) => {
        const internals = engine as unknown as {
          pushException: (item: Omit<WorkstationExceptionCard, "id" | "createdAt">) => void;
        };
        internals.pushException({
          kind: "captcha",
          severity: "critical",
          title: "抖店导出触发人工验证",
          detail: "请人工完成验证",
        });

        const beforeIncidents = forensics.listRecentIncidents().length;
        const report = await engine.runSelfCheck({ mode: "light", force: true });
        assert.equal(browserProbeCalls, 0, "manualOnly riskPaused must NOT probe live Douyin browser pages");
        assert.equal(report.status, "red");
        assert.equal(forensics.listRecentIncidents().length, beforeIncidents, "must NOT record duplicate forensic incident");
        assert.equal(engine.getSnapshot().riskPaused?.manualOnly, true);
        assert.equal(engine.getSnapshot().exceptions.some((e) => e.kind === "captcha"), true);
      },
    );

    // Non-manual Doudian riskPaused: also skips live browser probes, preserves pausedAt, and never auto-clears via runSelfCheck
    let browserProbeCalls2 = 0;
    let healthStatus: "yellow" | "green" = "yellow";
    const cloud2 = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
      "admin.systemHealthCheck": () => ({ status: healthStatus, checks: {} }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
    });
    const egoDriver2 = new DoudianEgoCdpDriver({ transport: makeTransport(), cloud: cloud2 });
    egoDriver2.probeSessionAndAddressBook = async () => {
      browserProbeCalls2++;
      return {
        pageUrl: "https://fxg.jinritemai.com/ffa/mshop/address-list",
        finalUrl: "https://fxg.jinritemai.com/ffa/mshop/address-list",
        authRedirected: false,
        captchaDetected: false,
        addressBook: { normalAddressCount: 5, addAddressBlockedToday: false, addresses: [] },
      };
    };
    const origPausedAt = Date.now() - 10_000;
    await withEngine(
      {
        cloud: cloud2,
        egoDriver: egoDriver2,
        forensics,
        initialConfig: { cloudAdminToken: "tok_test", channelDriver: "ego_cdp", autopilotEnabled: false },
        initialRiskPaused: {
          kind: "captcha",
          source: "doudian",
          reason: "滑块验证",
          pausedAt: origPausedAt,
        },
      },
      async ({ engine }) => {
        const internals = engine as unknown as {
          pushException: (item: Omit<WorkstationExceptionCard, "id" | "createdAt">) => void;
        };
        internals.pushException({
          kind: "captcha",
          severity: "critical",
          title: "抖店触发安全验证",
          detail: "请人工完成验证",
        });

        const beforeIncidents2 = forensics.listRecentIncidents().length;
        const r1 = await engine.runSelfCheck({ mode: "light", force: true });
        assert.equal(browserProbeCalls2, 0, "automatic Doudian riskPaused must NOT probe live Douyin browser pages");
        assert.equal(r1.status, "red");
        assert.equal(engine.getSnapshot().riskPaused?.pausedAt, origPausedAt, "must preserve original pausedAt");
        assert.equal(forensics.listRecentIncidents().length, beforeIncidents2, "must NOT record duplicate forensic incident");
        assert.equal(engine.getSnapshot().exceptions.some((e) => e.kind === "captcha"), true, "captcha card must stay in sync with riskPaused");

        healthStatus = "green";
        const r2 = await engine.runSelfCheck({ mode: "light", force: true });
        assert.equal(browserProbeCalls2, 0, "green cloud health must still NOT probe live browser pages under Doudian riskPaused");
        assert.equal(r2.status, "red");
        assert.equal(engine.getSnapshot().riskPaused?.pausedAt, origPausedAt, "runSelfCheck must not auto-clear or overwrite Doudian riskPaused");
        assert.equal(engine.getSnapshot().exceptions.some((e) => e.kind === "captcha"), true, "captcha card remains until probeRiskRecovery/clearRiskPause");
      },
    );
  });
});

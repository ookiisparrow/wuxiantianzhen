import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { BrowserSession } from "../browserSession.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { DEFAULT_PROD_CLOUD_ENDPOINT_URL, acquireWorkstationInstanceLock } from "../server.ts";
import {
  DispatchWalStuckError,
  hasSubmittingDispatchCheckpoint,
  loadDispatchCheckpoints,
  loadPendingDispatchCheckpoints,
  saveDispatchCheckpoints,
  upsertDispatchCheckpoint,
} from "../stateStore.ts";
import {
  makeCapture,
  makeCaptureByRoute,
  makeDeltaProbe,
  makeDispatchGroup,
  makeGoodSnap,
  makeMockCloud,
  makeParcelJson,
  makeSubmitRes,
  makeTransport,
  withEngine,
  withTempDir,
  withWorkstationServer,
} from "./_helpers.ts";

const LOCAL_DB = "http://127.0.0.1:3880/wxtz-api";
const PROD_DB = DEFAULT_PROD_CLOUD_ENDPOINT_URL;

test("PR-21a.1: acquires exclusive BrowserSession lock before reading disk WAL or running shop identity probe, and caps concurrent writes at 1", async () => {
  await withTempDir("wxtz-pr21a-lock-order-", async (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");
    saveDispatchCheckpoints(walPath, [
      {
        checkpointKey: "dispatch:usr_w1:6948210000000000001",
        doudianShopId: "D1",
        cloudEnvStage: "local",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: ["6948210000000000001"],
        status: "submitting",
        updatedAt: Date.now() - 1000,
      },
    ]);

    let deltaProbeCalls = 0;
    let captureCalls = 0;
    let onlinePostCalls = 0;
    let cancelCalls = 0;

    const session = new BrowserSession();
    const cloud = makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({
        groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948210000000000002"] })],
      }),
      "admin.getCopilotStateSnapshot": () => ({ autoReshipTasks: [] }),
    });
    const transport = makeTransport({
      async runDeltaProbe() {
        deltaProbeCalls++;
        return makeDeltaProbe({ ok: true, observedShopId: "1110001" });
      },
      async capturePassiveJson(p) {
        captureCalls++;
        return makeCapture(p.pageUrl);
      },
      async executeOnlinePostGroup({ input }) {
        onlinePostCalls++;
        return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD21A100001"]);
      },
      async cancelOnlinePostPickup() {
        cancelCalls++;
        return { outcome: "cancelled", detail: "ok" };
      },
    });
    const driver = new DoudianEgoCdpDriver({
      transport,
      cloud,
      browserSession: session,
      dispatchCheckpointPath: walPath,
      doudianShopId: "D1",
      getCloudEnvStage: () => "local",
    });
    driver.bindShopPlatformId("D1", "1110001");

    let holderEntered!: () => void;
    const holderEnteredP = new Promise<void>((r) => {
      holderEntered = r;
    });
    let releaseHolder!: () => void;
    const releaseHolderP = new Promise<void>((r) => {
      releaseHolder = r;
    });
    const holderP = session.runExclusive("holder_op", async () => {
      holderEntered();
      await releaseHolderP;
    });
    await holderEnteredP;

    try {
      await assert.rejects(
        () => driver.reconcilePendingDispatchWal(false),
        /BROWSER_BUSY/,
        "reconcilePendingDispatchWal must fail with BROWSER_BUSY before reading WAL or capturing parcels",
      );
      await assert.rejects(
        () => driver.executeDispatchWave({ mode: "full_auto" }),
        /BROWSER_BUSY/,
        "executeDispatchWave must fail with BROWSER_BUSY before ensureActiveShopIdentity/runDeltaProbe",
      );
      await assert.rejects(
        () => driver.executeAutoReshipTasks(),
        /BROWSER_BUSY/,
        "executeAutoReshipTasks must fail with BROWSER_BUSY before ensureActiveShopIdentity/runDeltaProbe",
      );
      await assert.rejects(
        () => driver.pullOrdersAndAftersales({ forceFull: true }),
        /BROWSER_BUSY/,
        "pullOrdersAndAftersales must fail with BROWSER_BUSY before WAL reconcile or browser capture",
      );
      await assert.rejects(
        () => driver.reconcileParcelsAndBills(),
        /BROWSER_BUSY/,
        "reconcileParcelsAndBills must fail with BROWSER_BUSY before browser capture",
      );
    } finally {
      releaseHolder();
      await holderP;
    }

    assert.equal(deltaProbeCalls, 0, "ensureActiveShopIdentity must not invoke runDeltaProbe before acquiring lock");
    assert.equal(captureCalls, 0, "browser capture must not run before acquiring lock");
    assert.equal(onlinePostCalls, 0, "dispatch write must not run while lock is held");
    assert.equal(cancelCalls, 0, "cancel pickup must not run while lock is held");

    saveDispatchCheckpoints(walPath, []);
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((r) => {
      firstStarted = r;
    });

    const concurrentTransport = makeTransport({
      capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }),
      async executeOnlinePostGroup({ input }) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        firstStarted();
        try {
          await firstGate;
          return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD21A100002"]);
        } finally {
          inFlight--;
        }
      },
    });
    const concurrentCloud = makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({
        groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948210000000000002"] })],
      }),
      "admin.importDouyinLogistics": () => ({ pickupScheduledUpdated: 1 }),
    });

    await withEngine(
      {
        cloud: concurrentCloud,
        transport: concurrentTransport,
        egoDriver: new DoudianEgoCdpDriver({
          transport: concurrentTransport,
          cloud: concurrentCloud,
          dispatchCheckpointPath: walPath,
          doudianShopId: "D1",
          waybillRetryDelaysMs: [0],
        }),
        initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto" },
      },
      async ({ engine }) => {
        const p1 = engine.executeDispatchWave({ mode: "full_auto" });
        await firstStartedP;
        await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), /工作站正忙/);
        releaseFirst();
        const r1 = await p1;
        assert.equal(r1.dispatchedWeavers, 1);
        assert.equal(maxInFlight, 1, "at most 1 concurrent browser write may execute");
      },
    );
  });
});

test("PR-21a.2: recovery ops (WAL reconcile + reship rollback cancel + browser self-heal) reuse the held BrowserLockToken without recursive wait", async () => {
  await withTempDir("wxtz-pr21a-lock-reuse-", async (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");
    upsertDispatchCheckpoint(walPath, {
      checkpointKey: "reship:pkg_reuse_1",
      packageId: "pkg_reuse_1",
      doudianShopId: "D1",
      cloudEnvStage: "local",
      weaverId: "usr_w1",
      weaverNo: "ZJ26101",
      targetOrderIds: ["6948210000000000010"],
      status: "pending_waybill_upload",
      trackingNos: ["ZT21A_RESHIP_01"],
      waybills: [{ externalOrderId: "6948210000000000010", trackingNo: "ZT21A_RESHIP_01", carrierCode: "zto" }],
      failedCarrierCode: "yunda",
      updatedAt: Date.now() - 2_000,
    });

    const session = new BrowserSession();
    const observedTokens: unknown[] = [];
    let recoverCalls = 0;
    let addressProbeAttempts = 0;
    let cancelCalls = 0;

    const cloud = makeMockCloud({
      "admin.recordAutoReship": () => {
        throw new Error("[INVALID_STATE_TRANSITION] 该包裹存在进行中的售后或退单");
      },
      "admin.recordAutoReshipCancelOnly": () => ({ ok: true }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
      "admin.systemHealthCheck": () => ({ status: "green", checks: {} }),
      "admin.overview": () => ({ envStage: "local", aftersaleCases: [] }),
    });
    const transport = makeTransport({
      async capturePassiveJson(p) {
        if (p.pageUrl.includes("address-list") || p.directFetchKind === "addressList") {
          addressProbeAttempts++;
          if (addressProbeAttempts === 1) {
            throw new Error("fetch_timeout: simulated browser hang during self-check");
          }
          return makeCapture(p.pageUrl, [
            { url: "/shopuser/tshopuser/getAfterSaleList", status: 200, body: { code: 0, data: { total: 0, list: [] } } },
          ]);
        }
        return makeCaptureByRoute({ aftersales: { data: { items: [] } }, orders: { code: 0, data: [] } })(p);
      },
      async cancelOnlinePostPickup(params) {
        cancelCalls++;
        observedTokens.push(params.lockToken);
        assert.equal(session.isOwnedLockToken(params.lockToken), true);
        return { outcome: "cancelled", trackingNo: params.trackingNo, detail: "cancelled" };
      },
      async recoverBrowserNetwork() {
        recoverCalls++;
        assert.equal(session.isLocked(), true, "recoverBrowserNetwork inside selfCheck must reuse held lock");
        return { recovered: true, stage: "network_service", detail: "restarted network service" };
      },
    });
    const egoDriver = new DoudianEgoCdpDriver({
      transport,
      cloud,
      browserSession: session,
      dispatchCheckpointPath: walPath,
      doudianShopId: "D1",
      waybillRetryDelaysMs: [0],
    });

    await withEngine(
      {
        cloud,
        egoDriver,
        browserSession: session,
        initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto" },
      },
      async ({ engine }) => {
        const waveRes = await engine.executeDispatchWave({ mode: "full_auto" });
        assert.equal(waveRes.dispatchedWeavers, 0);
        assert.equal(cancelCalls, 1, "reconcilePendingDispatchWal must cancel stale reship tracking using reused lock");
        assert.equal(observedTokens.length, 1);
        assert.deepEqual(loadPendingDispatchCheckpoints(walPath), [], "WAL must clear after rollback cancel");
        assert.equal(session.isLocked(), false);

        upsertDispatchCheckpoint(walPath, {
          checkpointKey: "reship:pkg_reuse_2",
          packageId: "pkg_reuse_2",
          doudianShopId: "D1",
          cloudEnvStage: "local",
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          targetOrderIds: ["6948210000000000011"],
          status: "pending_waybill_upload",
          trackingNos: ["ZT21A_RESHIP_02"],
          waybills: [{ externalOrderId: "6948210000000000011", trackingNo: "ZT21A_RESHIP_02", carrierCode: "zto" }],
          updatedAt: Date.now() - 1_000,
        });
        await engine.runOrdersAndStockCruise({ pullOnly: true, forceFull: true });
        assert.equal(cancelCalls, 2);
        assert.deepEqual(loadPendingDispatchCheckpoints(walPath), []);
        assert.equal(session.isLocked(), false);

        const sc = await engine.runSelfCheck({ mode: "light", force: true });
        assert.equal(recoverCalls, 1);
        assert.equal(sc.status, "green");
        assert.equal(session.isLocked(), false);
      },
    );
  });
});

test("PR-21a.3: clearing or evicting UI alerts never unblocks residual, corrupt, or unreadable disk WAL", async () => {
  await withTempDir("wxtz-pr21a-wal-disk-truth-", async (dir) => {
    const walSubDir = path.join(dir, "wal-dir");
    fs.mkdirSync(walSubDir, { recursive: true });
    const walPath = path.join(walSubDir, "dispatch-wal.json");

    let onlinePostCalls = 0;
    const heartbeatPayloads: Array<Record<string, unknown>> = [];
    const cloud = makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({
        groups: [makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: ["6948210000000000022"] })],
      }),
      "admin.workstationHeartbeat": (p) => {
        heartbeatPayloads.push(p);
        return { ok: true, pendingCancelPickupCount: 0 };
      },
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
      "admin.systemHealthCheck": () => ({ status: "green", checks: {} }),
    });
    const transport = makeTransport({
      capturePassiveJson: makeCaptureByRoute({
        parcels: { data: { list: [] } },
        aftersales: { data: { items: [] } },
        addresses: { code: 0, data: { total: 0, list: [] } },
      }),
      async executeOnlinePostGroup({ input }) {
        onlinePostCalls++;
        return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD21A_NEVER"]);
      },
    });
    const egoDriver = new DoudianEgoCdpDriver({
      transport,
      cloud,
      dispatchCheckpointPath: walPath,
      doudianShopId: "D1",
      waybillRetryDelaysMs: [0],
    });

    await withEngine(
      {
        cloud,
        egoDriver,
        initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto" },
      },
      async ({ engine }) => {
        saveDispatchCheckpoints(walPath, [
          {
            checkpointKey: "dispatch:usr_w1:6948210000000000021",
            doudianShopId: "D1",
            cloudEnvStage: "local",
            weaverId: "usr_w1",
            weaverNo: "ZJ26101",
            targetOrderIds: ["6948210000000000021"],
            status: "submitting",
            updatedAt: Date.now() - 5_000,
          },
        ]);
        await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), DispatchWalStuckError);
        const stuckCards = engine.getSnapshot().exceptions.filter((e) => e.kind === "dispatch_wal_stuck");
        assert.equal(stuckCards.length, 1);

        engine.resolveException(stuckCards[0]!.id);
        assert.equal(engine.getSnapshot().exceptions.some((e) => e.kind === "dispatch_wal_stuck"), false);

        await engine.sendCloudHeartbeat();
        assert.ok(
          String(heartbeatPayloads.at(-1)?.criticalHaltReason ?? "").includes("WAL"),
          "heartbeat must still report critical halt when disk WAL is stuck after UI alert clearance",
        );
        const sc = await engine.runSelfCheck({ mode: "light", force: true });
        assert.equal(sc.items.find((i) => i.id === "workstation_queue")?.status, "fail");

        await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), DispatchWalStuckError);
        assert.equal(onlinePostCalls, 0);
        assert.equal(engine.getSnapshot().exceptions.some((e) => e.kind === "dispatch_wal_stuck"), true);

        for (let i = 0; i < 35; i++) {
          engine.recordStartupWarning(`噪声告警 ${i}`, `detail ${i}`, { severity: "critical", entityKey: `noise_${i}` });
        }
        assert.equal(
          engine.getSnapshot().exceptions.some((e) => e.kind === "dispatch_wal_stuck"),
          false,
          "dispatch_wal_stuck should have been evicted from the 30-card UI list",
        );
        await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), DispatchWalStuckError);
        assert.equal(onlinePostCalls, 0, "evicting UI card must not allow new dispatch while disk WAL remains");

        for (const badContent of [
          "{not-valid-json",
          JSON.stringify({ notAnArray: true }),
          JSON.stringify([{ weaverId: "usr_w1", weaverNo: "ZJ26101", targetOrderIds: [], status: "submitting", updatedAt: Date.now() }]),
        ]) {
          fs.writeFileSync(walPath, badContent, "utf8");
          for (const e of engine.getSnapshot().exceptions) engine.resolveException(e.id);
          assert.equal(hasSubmittingDispatchCheckpoint(walPath), true);
          await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), DispatchWalStuckError);
          assert.equal(onlinePostCalls, 0);
        }

        fs.rmSync(walPath, { force: true });
        fs.mkdirSync(walPath);
        try {
          for (const e of engine.getSnapshot().exceptions) engine.resolveException(e.id);
          assert.throws(() => loadDispatchCheckpoints(walPath), DispatchWalStuckError);
          assert.equal(hasSubmittingDispatchCheckpoint(walPath), true);
          await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), DispatchWalStuckError);
          assert.equal(onlinePostCalls, 0);
        } finally {
          fs.rmSync(walPath, { recursive: true, force: true });
        }

        if (typeof process.getuid !== "function" || process.getuid() !== 0) {
          fs.writeFileSync(walPath, "[]", { encoding: "utf8", mode: 0o600 });
          fs.chmodSync(walPath, 0o000);
          try {
            assert.throws(() => loadDispatchCheckpoints(walPath), DispatchWalStuckError);
            assert.equal(hasSubmittingDispatchCheckpoint(walPath), true);
            await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), DispatchWalStuckError);
            assert.equal(onlinePostCalls, 0);
          } finally {
            fs.chmodSync(walPath, 0o600);
          }

          fs.chmodSync(walSubDir, 0o000);
          try {
            assert.throws(() => loadDispatchCheckpoints(walPath), DispatchWalStuckError);
            assert.equal(hasSubmittingDispatchCheckpoint(walPath), true);
            await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), DispatchWalStuckError);
            assert.equal(onlinePostCalls, 0);
          } finally {
            fs.chmodSync(walSubDir, 0o700);
          }
        }
      },
    );
  });
});

test("PR-21a.4: reconciliation failure releases BrowserSession lock while keeping disk WAL blocking intact", async () => {
  await withTempDir("wxtz-pr21a-fail-release-", async (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");
    saveDispatchCheckpoints(walPath, [
      {
        checkpointKey: "dispatch:usr_w1:6948210000000000040",
        doudianShopId: "D1",
        cloudEnvStage: "local",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: ["6948210000000000040"],
        status: "submitting",
        updatedAt: Date.now() - 5_000,
      },
    ]);

    let parcelMode: "empty" | "truncated" | "network_error" = "empty";
    let onlinePostCalls = 0;
    const session = new BrowserSession();
    const cloud = makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({
        groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948210000000000041"] })],
      }),
    });
    const transport = makeTransport({
      async runDeltaProbe() {
        return makeDeltaProbe({ ok: true });
      },
      async capturePassiveJson(p) {
        if (parcelMode === "network_error") throw new Error("fetch failed: ECONNRESET");
        if (parcelMode === "truncated") {
          return makeCapture(p.pageUrl, [{ url: "/parcel/package/list", status: 200, body: { code: 0, data: { list: [] } } }], {
            truncated: true,
            stopReason: "max_pages_reached",
          });
        }
        return makeCapture(p.pageUrl, [{ url: "/parcel/package/list", status: 200, body: { code: 0, data: { list: [] } } }]);
      },
      async executeOnlinePostGroup({ input }) {
        onlinePostCalls++;
        return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD21A_NEVER"]);
      },
    });
    const egoDriver = new DoudianEgoCdpDriver({
      transport,
      cloud,
      browserSession: session,
      dispatchCheckpointPath: walPath,
      doudianShopId: "D1",
      waybillRetryDelaysMs: [0],
    });

    await withEngine(
      {
        cloud,
        egoDriver,
        browserSession: session,
        initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto" },
      },
      async ({ engine }) => {
        for (const mode of ["empty", "truncated", "network_error"] as const) {
          parcelMode = mode;
          await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }));
          assert.equal(session.isLocked(), false, `mode=${mode}: BrowserSession lock must be released on reconcile failure`);
          assert.equal(engine.isRunning(), false, `mode=${mode}: engine.isRunning() must return false after reconcile failure`);
          assert.equal(engine.getSnapshot().phase, "idle");
          const probe = await engine.runDeltaProbe();
          assert.equal(probe?.ok, true, `mode=${mode}: subsequent non-blocked op must acquire released lock cleanly`);
          assert.equal(loadPendingDispatchCheckpoints(walPath).length, 1, `mode=${mode}: pending WAL must stay on disk`);
          assert.equal(onlinePostCalls, 0, `mode=${mode}: business dispatch write must stay blocked`);
        }
      },
    );
  });
});

test("PR-21a.5: after crash & restart, verifying parcel center clears WAL, auto-clears dispatch_wal_stuck card, and resumes dispatching without double-booking", async () => {
  await withTempDir("wxtz-pr21a-restart-recover-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const walPath = path.join(dir, "dispatch-wal.json");
    const crashedOrderId = "6948210000000000050";
    const nextOrderId = "6948210000000000051";
    const bookedOrderIds: string[] = [];
    const importedRows: Array<{ externalOrderId: string; trackingNo: string }> = [];
    let parcelVisible = false;

    const makeCloud = () =>
      makeMockCloud({
        "admin.listDoudianDispatchQueue": () => {
          const alreadyBooked = importedRows.some((r) => r.externalOrderId === crashedOrderId);
          return {
            groups: alreadyBooked
              ? [makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: [nextOrderId] })]
              : [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: [crashedOrderId] })],
          };
        },
        "admin.importDouyinLogistics": (p) => {
          for (const row of (p.rows as Array<{ externalOrderId: string; trackingNo: string }>) ?? []) {
            importedRows.push({ externalOrderId: row.externalOrderId, trackingNo: row.trackingNo });
          }
          return { pickupScheduledUpdated: ((p.rows as unknown[]) ?? []).length };
        },
      });

    const boot1Transport = makeTransport({
      capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }),
      async executeOnlinePostGroup({ input }) {
        bookedOrderIds.push(...input.targetOrderIds);
        throw new Error("CDP_BROWSER_DISCONNECTED: simulated crash right after booking");
      },
    });
    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        dispatchCheckpointPath: walPath,
        transport: boot1Transport,
        cloudClient: makeCloud(),
        waybillRetryDelaysMs: [0],
        initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto", doudianShopId: "D1" },
      },
      async ({ ws }) => {
        const res = await ws.engine.executeDispatchWave({ mode: "full_auto" });
        assert.equal(res.haltedEarly, true);
        const pending = loadPendingDispatchCheckpoints(walPath);
        assert.equal(pending.length, 1);
        assert.equal(pending[0]?.doudianShopId, "D1");
        assert.equal(pending[0]?.cloudEnvStage, "local");
      },
    );
    assert.deepEqual(bookedOrderIds, [crashedOrderId]);
    assert.equal(importedRows.length, 0);

    const boot2Transport = makeTransport({
      capturePassiveJson: makeCaptureByRoute({
        aftersales: { data: { items: [] } },
        parcels: () => ({
          data: {
            list: parcelVisible ? [makeParcelJson("YD21A_RECOVERED_50", [{ orderId: crashedOrderId }], { express: "yunda" })] : [],
          },
        }),
      }),
      async executeOnlinePostGroup({ input }) {
        bookedOrderIds.push(...input.targetOrderIds);
        return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD21A_NEXT_51"]);
      },
    });
    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        dispatchCheckpointPath: walPath,
        transport: boot2Transport,
        cloudClient: makeCloud(),
        waybillRetryDelaysMs: [0],
      },
      async ({ ws }) => {
        await assert.rejects(() => ws.engine.executeDispatchWave({ mode: "full_auto" }), DispatchWalStuckError);
        assert.equal(ws.engine.getSnapshot().exceptions.some((e) => e.kind === "dispatch_wal_stuck"), true);
        assert.equal(ws.engine.isRunning(), false);
        assert.deepEqual(bookedOrderIds, [crashedOrderId]);

        parcelVisible = true;
        const recoveredWave = await ws.engine.executeDispatchWave({ mode: "full_auto" });
        assert.equal(recoveredWave.dispatchedWeavers, 1);
        assert.deepEqual(loadPendingDispatchCheckpoints(walPath), []);
        assert.equal(ws.engine.getSnapshot().exceptions.some((e) => e.kind === "dispatch_wal_stuck"), false);
        assert.equal(importedRows.some((r) => r.externalOrderId === crashedOrderId && r.trackingNo === "YD21A_RECOVERED_50"), true);
        assert.deepEqual(bookedOrderIds, [crashedOrderId, nextOrderId], "recovered order must never be double-booked");
      },
    );
  });
});

test("PR-21a.6: switching shop or env blocks cross-contamination (409 on active run/WAL/queue, and WAL_SCOPE_MISMATCH on mismatched restart)", async () => {
  await withTempDir("wxtz-pr21a-shop-env-isolation-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const walPath = path.join(dir, "dispatch-wal.json");
    const d1OrderId = "6948210000000000060";
    saveDispatchCheckpoints(walPath, [
      {
        checkpointKey: `dispatch:usr_w1:${d1OrderId}`,
        doudianShopId: "D1",
        cloudEnvStage: "prod",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: [d1OrderId],
        status: "submitting",
        updatedAt: Date.now() - 5_000,
      },
    ]);

    let cloudImports = 0;
    let parcelCaptures = 0;
    let onlinePostCalls = 0;
    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" } }),
      "admin.workstationHeartbeat": () => ({ ok: true }),
      "admin.listDoudianDispatchQueue": () => ({
        groups: [makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: ["6948210000000000061"] })],
      }),
      "admin.importDouyinLogistics": () => {
        cloudImports++;
        return { pickupScheduledUpdated: 1 };
      },
    });
    const transport = makeTransport({
      async capturePassiveJson(p) {
        parcelCaptures++;
        if (p.directFetchKind === "parcelCenter" || p.pageUrl.includes("parcel")) {
          return makeCapture(p.pageUrl, [
            { url: "https://fxg.jinritemai.com/shopuser/power/getPackageList", status: 200, body: { code: 0, data: { list: [makeParcelJson("YD21A_WRONG_CTX", [{ orderId: d1OrderId }])] } } },
          ]);
        }
        return makeCapture(p.pageUrl, [{ url: "https://fxg.jinritemai.com/api/sc/onlinedeliver/settlement/QuerySettlementList", status: 200, body: { code: 0, data: { list: [] } } }]);
      },
      async executeOnlinePostGroup({ input }) {
        onlinePostCalls++;
        return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD21A_NEVER"]);
      },
    });

    await withWorkstationServer(
      {
        statePath: null,
        queuePath: null,
        dispatchCheckpointPath: walPath,
        transport,
        cloudClient: cloud,
        initialConfig: { cloudEndpointUrl: PROD_DB, cloudAdminToken: "tok_prod", doudianShopId: "D2", autopilotMode: "full_auto" },
      },
      async ({ ws }) => {
        await assert.rejects(
          () => ws.engine.executeDispatchWave({ mode: "full_auto" }),
          (err: unknown) => err instanceof DispatchWalStuckError && /WAL_SCOPE_MISMATCH/.test(err.message),
        );
        assert.equal(cloudImports, 0);
        assert.equal(parcelCaptures, 0);
        assert.equal(onlinePostCalls, 0);
        assert.equal(ws.engine.isRunning(), false, "lock must be released after WAL_SCOPE_MISMATCH");
        assert.equal(loadPendingDispatchCheckpoints(walPath).length, 1, "D1/prod WAL must remain untouched on disk");

        await ws.engine.reconcileParcelsAndBills();
        assert.equal(loadPendingDispatchCheckpoints(walPath).length, 1, "D2 parcel reconcile must NOT clear D1 pending WAL");
      },
    );

    cloudImports = 0;
    parcelCaptures = 0;
    await withWorkstationServer(
      {
        statePath: null,
        queuePath: null,
        dispatchCheckpointPath: walPath,
        transport,
        cloudClient: cloud,
        initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok_local", doudianShopId: "D1", autopilotMode: "full_auto" },
      },
      async ({ ws }) => {
        await assert.rejects(
          () => ws.engine.executeDispatchWave({ mode: "full_auto" }),
          (err: unknown) => err instanceof DispatchWalStuckError && /WAL_SCOPE_MISMATCH/.test(err.message),
        );
        assert.equal(cloudImports, 0);
        assert.equal(parcelCaptures, 0);
        assert.equal(loadPendingDispatchCheckpoints(walPath).length, 1, "D1/prod WAL must remain untouched under local env");
      },
    );

    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        dispatchCheckpointPath: walPath,
        transport,
        cloudClient: cloud,
        initialConfig: { cloudEndpointUrl: PROD_DB, cloudAdminToken: "tok_prod", doudianShopId: "D1", autopilotEnabled: false },
      },
      async ({ ws, req }) => {
        const swBlockedWal = await req("/api/workstation/config", { body: { doudianShopId: "D2" } });
        assert.equal(swBlockedWal.status, 409);
        assert.equal(((await swBlockedWal.json()) as { code: string }).code, "DISPATCH_WAL_STUCK");
        assert.equal(ws.engine.getConfig().doudianShopId, "D1");

        await ws.egoDriver.reconcilePendingDispatchWal(false);
        assert.equal(loadPendingDispatchCheckpoints(walPath).length, 0);
        assert.equal(cloudImports, 1);

        upsertDispatchCheckpoint(walPath, {
          checkpointKey: "dispatch:usr_w1:AUDIT_D1",
          doudianShopId: "D1",
          cloudEnvStage: "prod",
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          targetOrderIds: ["AUDIT_D1"],
          status: "submitted",
          updatedAt: Date.now(),
        });
        ws.taskQueue.pause("paused_manual");
        ws.taskQueue.enqueue({ kind: "dispatch", payload: { mode: "full_auto" } });
        const swBlockedQueue = await req("/api/workstation/config", { body: { doudianShopId: "D2" } });
        assert.equal(swBlockedQueue.status, 409);
        assert.equal(((await swBlockedQueue.json()) as { code: string }).code, "WORKSTATION_BUSY");
        assert.equal(ws.engine.getConfig().doudianShopId, "D1");
      },
    );

    saveDispatchCheckpoints(walPath, [
      {
        checkpointKey: "dispatch:usr_w1:AUDIT_D1_ONLY",
        doudianShopId: "D1",
        cloudEnvStage: "prod",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: ["AUDIT_D1_ONLY"],
        status: "submitted",
        updatedAt: Date.now(),
      },
    ]);
    await withWorkstationServer(
      {
        statePath: null,
        queuePath: null,
        dispatchCheckpointPath: walPath,
        transport,
        cloudClient: cloud,
        initialConfig: { cloudEndpointUrl: PROD_DB, cloudAdminToken: "tok_prod", doudianShopId: "D1", autopilotEnabled: false },
      },
      async ({ ws, req }) => {
        const swOk = await req("/api/workstation/config", { body: { doudianShopId: "D2" } });
        assert.equal(swOk.status, 200);
        assert.equal(ws.engine.getConfig().doudianShopId, "D2");
        assert.deepEqual(loadDispatchCheckpoints(walPath), [], "old shop submitted audit checkpoints must clear after clean shop switch");
      },
    );
  });
});

test("PR-21a.7: dead_letter queue tasks block both shop switch and switch-env (#46)", async () => {
  await withTempDir("wxtz-pr21a-dead-letter-guard-", async (dir) => {
    const queuePath = path.join(dir, "workstation-state.json.queue.json");
    const walPath = path.join(dir, "dispatch-wal.json");
    saveDispatchCheckpoints(walPath, []);
    fs.writeFileSync(
      queuePath,
      JSON.stringify({
        version: 1,
        breakerState: "closed",
        tasks: [
          {
            id: "tsk_dlq_shop_d1",
            kind: "dispatch",
            idempotencyKey: "dispatch:dlq_d1",
            payload: { mode: "full_auto" },
            status: "dead_letter",
            attempts: 3,
            maxAttempts: 3,
            createdAt: Date.now() - 10_000,
            updatedAt: Date.now() - 5_000,
            lastError: "fatal failure on D1",
          },
        ],
      }),
      "utf8",
    );

    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" } }),
      "admin.workstationHeartbeat": () => ({ ok: true }),
    });
    const transport = makeTransport({});

    await withWorkstationServer(
      {
        statePath: null,
        queuePath,
        dispatchCheckpointPath: walPath,
        transport,
        cloudClient: cloud,
        initialConfig: { cloudEndpointUrl: PROD_DB, cloudAdminToken: "tok_prod", doudianShopId: "D1", autopilotEnabled: false },
      },
      async ({ ws, req }) => {
        assert.equal(ws.taskQueue.getSnapshot().counts.dead_letter, 1);

        const shopRes = await req("/api/workstation/config", { body: { doudianShopId: "D2" } });
        assert.equal(shopRes.status, 409);
        assert.equal(((await shopRes.json()) as { code: string }).code, "WORKSTATION_BUSY");
        assert.equal(ws.engine.getConfig().doudianShopId, "D1");

        const envRes = await req("/api/workstation/switch-env", {
          body: { target: "local", cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok_local" },
        });
        assert.equal(envRes.status, 409);
        assert.equal(((await envRes.json()) as { code: string }).code, "WORKSTATION_BUSY");
        assert.equal(ws.engine.getConfig().cloudEndpointUrl, PROD_DB);
      },
    );
  });
});

test("BP14-C1: acquireWorkstationInstanceLock serializes stale reaping behind .reap.lock, preserves reapPath on restore failure, reaps symlinks safely, and guards release idempotency", async () => {
  const { spawn } = await import("node:child_process");
  const getDeadPid = () =>
    new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
      const pid = child.pid;
      child.on("error", reject);
      child.on("exit", () => (pid ? resolve(pid) : reject(new Error("Missing child pid"))));
    });

  await withTempDir("wxtz-bp14-c1-ws-lock-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const lockPath = `${statePath}.lock`;
    const reapLockPath = `${lockPath}.reap.lock`;
    const deadPid = await getDeadPid();

    fs.writeFileSync(lockPath, `${deadPid}\n`, { encoding: "utf8", mode: 0o600 });
    fs.writeFileSync(reapLockPath, JSON.stringify({ pid: process.pid, nonce: "live-reaper", startedAtMs: Date.now() }), "utf8");

    const blocked = acquireWorkstationInstanceLock(statePath, process.pid, Date.now, { maxReapWaitMs: 50 });
    assert.equal(blocked.acquired, false);
    assert.equal(fs.readFileSync(lockPath, "utf8").trim(), String(deadPid), "live .reap.lock must block stale reap");

    fs.writeFileSync(reapLockPath, JSON.stringify({ pid: deadPid, nonce: "dead-reaper", startedAtMs: Date.now() - 10_000 }), "utf8");
    const lock1 = acquireWorkstationInstanceLock(statePath, process.pid, Date.now, { maxReapWaitMs: 250 });
    assert.equal(lock1.acquired, true);
    assert.equal(fs.existsSync(reapLockPath), false);
    lock1.release();
    assert.equal(fs.existsSync(lockPath), false);
    assert.doesNotThrow(() => lock1.release());

    const lock2 = acquireWorkstationInstanceLock(statePath, process.pid);
    assert.equal(lock2.acquired, true);
    lock1.release();
    assert.equal(fs.existsSync(lockPath), true);
    lock2.release();
    assert.equal(fs.existsSync(lockPath), false);

    const target = path.join(dir, "do-not-delete.txt");
    fs.writeFileSync(target, "keep", "utf8");
    fs.symlinkSync(target, lockPath);
    const afterSymlink = acquireWorkstationInstanceLock(statePath, process.pid);
    assert.equal(afterSymlink.acquired, true);
    assert.equal(fs.readFileSync(target, "utf8"), "keep");
    afterSymlink.release();

    const origWarn = console.warn;
    console.warn = () => {};
    try {
      fs.writeFileSync(lockPath, "424242\n", "utf8");
      let calls = 0;
      const preserveRes = acquireWorkstationInstanceLock(statePath, process.pid, Date.now, {
        maxReapWaitMs: 200,
        isPidAlive: (pid: number) => {
          if (pid === 424242) {
            calls += 1;
            if (calls === 2) {
              fs.writeFileSync(lockPath, `${process.pid}\n`, "utf8");
              return true;
            }
            return calls > 2;
          }
          return true;
        },
      });
      assert.equal(preserveRes.acquired, false);
      assert.equal(fs.readFileSync(lockPath, "utf8").trim(), String(process.pid));
      const preserved = fs.readdirSync(dir).filter((n) => n.startsWith("workstation-state.json.lock.reap-"));
      assert.equal(preserved.length, 1, `expected preserved reapPath, got: ${JSON.stringify(preserved)}`);
      assert.equal(fs.readFileSync(path.join(dir, preserved[0]!), "utf8"), "424242\n");

      const oldTime = new Date(Date.now() - 60_000);
      for (const raw of ['{"pid":true}', '{"pid":[1]}', '{"pid":" 1 "}']) {
        fs.writeFileSync(reapLockPath, raw, "utf8");
        fs.utimesSync(reapLockPath, oldTime, oldTime);
        const recovered = acquireWorkstationInstanceLock(statePath, process.pid, Date.now, { maxReapWaitMs: 120 });
        assert.equal(recovered.acquired, false, `live lock at lockPath should still block after reaping ${raw}`);
        assert.equal(fs.existsSync(reapLockPath), false, `aged corrupt reap.lock ${raw} must be reaped`);
      }

      fs.unlinkSync(lockPath);
      const holder = acquireWorkstationInstanceLock(statePath, process.pid, Date.now, { maxReapWaitMs: Number.NaN });
      assert.equal(holder.acquired, true, "NaN maxReapWaitMs must fall back cleanly");
      let checks = 0;
      const contender = acquireWorkstationInstanceLock(statePath, process.pid + 1, Date.now, {
        maxReapWaitMs: 120,
        isPidAlive: () => {
          checks += 1;
          if (checks === 2) {
            holder.release();
            return true;
          }
          return checks > 2;
        },
      });
      assert.equal(contender.acquired, false);
      assert.equal(fs.existsSync(lockPath), true, "restored lock remains until post-reap release()");
      holder.release();
      assert.equal(fs.existsSync(lockPath), false, "post-reap release() must unlink restored lock");
    } finally {
      console.warn = origWarn;
    }
  });
});

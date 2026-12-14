import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { BrowserSession } from "../browserSession.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { RiskForensicsStore } from "../ego/riskForensics.ts";
import { DispatchWalStuckError } from "../stateStore.ts";
import { makeDeltaProbe, makeMockCloud, makeTransport, withEngine, withTempDir } from "./_helpers.ts";

void test("BrowserSession enforces exclusive lock and always releases in finally", async () => {
  let now = 1_765_000_000_000;
  const session = new BrowserSession({ nowFn: () => now });
  assert.equal(session.isLocked(), false);
  assert.equal(session.getCurrentOp(), undefined);

  let releaseOp!: () => void;
  const opGate = new Promise<void>((r) => {
    releaseOp = r;
  });
  let opEntered!: () => void;
  const opEnteredP = new Promise<void>((r) => {
    opEntered = r;
  });

  const running = session.runExclusive("dispatch_wave", async (token) => {
    assert.equal(token.opName, "dispatch_wave");
    assert.equal(token.acquiredAt, now);
    assert.equal(session.isLocked(), true);
    assert.equal(session.getCurrentOp(), "dispatch_wave");
    opEntered();
    await opGate;
    return "ok";
  });

  await opEnteredP;
  await assert.rejects(
    () => session.runExclusive("delta_probe", async () => "should_not_run"),
    /BROWSER_BUSY.*dispatch_wave.*delta_probe/,
  );

  releaseOp();
  assert.equal(await running, "ok");
  assert.equal(session.isLocked(), false);
  assert.equal(session.getCurrentOp(), undefined);

  // Error inside critical section must still release lock
  now += 500;
  await assert.rejects(
    () =>
      session.runExclusive("boom_op", async () => {
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.equal(session.isLocked(), false);
  assert.equal(session.getCurrentOp(), undefined);
});

void test("P0-3: scanCsvHotFolder rejects with busy while executeDispatchWave is running and never calls cancelScheduledPickup", async () => {
  await withTempDir("wxtz-p0-3-scan-mutex-", async (hotDir) => {
    const orderCsv = [
      "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
      "6948000000000090001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001",
    ].join("\r\n");
    const refundCsv = [
      "\uFEFF子订单编号,售后状态,售后原因",
      "6948000000000090002,待商家同意退款,不想要了",
    ].join("\r\n");
    fs.writeFileSync(path.join(hotDir, "orders_mutex.csv"), orderCsv, "utf8");
    fs.writeFileSync(path.join(hotDir, "aftersales_mutex.csv"), refundCsv, "utf8");

    let csvCommitCalls = 0;
    let cancelPickupCalls = 0;
    let releaseDispatch!: () => void;
    const dispatchGate = new Promise<void>((r) => {
      releaseDispatch = r;
    });
    let dispatchStarted!: () => void;
    const dispatchStartedP = new Promise<void>((r) => {
      dispatchStarted = r;
    });

    const cloud = makeMockCloud({
      "admin.commitDouyinCsv": () => {
        csvCommitCalls++;
        return { createdPackages: 1, mergedOrders: 0, cancelledPreMake: 0, cancelPickupPendingPackageIds: ["pkg_cancel_1"] };
      },
      "admin.overview": () => ({
        aftersaleCases: [
          {
            packageId: "pkg_cancel_1",
            channel: "douyin_online",
            doudianShopId: "D1",
            aftersaleState: "cancel_pickup_pending",
            externalOrderIds: ["6948000000000090002"],
            trackingNo: "YD900000009001",
            weaverNo: "ZJ26108",
          },
        ],
      }),
    });

    const egoDriver = new DoudianEgoCdpDriver({ transport: makeTransport(), cloud });
    egoDriver.cancelScheduledPickup = async () => {
      cancelPickupCalls++;
      return { outcome: "cancelled", detail: "ok" };
    };

    await withEngine(
      {
        cloud,
        egoDriver,
        initialConfig: {
          cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api",
          cloudAdminToken: "tok_test",
          csvHotFolderDir: hotDir,
          autopilotEnabled: false,
        },
        adapterOverrides: {
          async executeDispatchWave() {
            dispatchStarted();
            await dispatchGate;
            return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
          },
        },
      },
      async ({ engine }) => {
        const dispatchPromise = engine.executeDispatchWave();
        try {
          await dispatchStartedP;
          await assert.rejects(() => engine.scanCsvHotFolder(), /工作站正忙/);
          assert.equal(csvCommitCalls, 0, "hot-folder scan must NOT ingest while dispatch wave holds browser mutex");
          assert.equal(cancelPickupCalls, 0, "cancelScheduledPickup must NOT run concurrently with dispatch wave");
        } finally {
          releaseDispatch();
          await dispatchPromise;
        }
      },
    );
  });
});

void test("P0-3: runDeltaProbe rejects with busy and pollFrontierPush skips drainFrontierEvents while executeDispatchWave is running", async () => {
  let deltaProbeCalls = 0;
  let frontierDrainCalls = 0;
  let releaseDispatch!: () => void;
  const dispatchGate = new Promise<void>((r) => {
    releaseDispatch = r;
  });
  let dispatchStarted!: () => void;
  const dispatchStartedP = new Promise<void>((r) => {
    dispatchStarted = r;
  });

  const transport = makeTransport({
    async runDeltaProbe() {
      deltaProbeCalls++;
      return makeDeltaProbe();
    },
    async drainFrontierEvents() {
      frontierDrainCalls++;
      return { installed: true, wsReadyState: 1, events: [] };
    },
  });

  await withEngine(
    {
      transport,
      initialConfig: {
        cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api",
        cloudAdminToken: "tok_test",
        autopilotEnabled: false,
      },
      adapterOverrides: {
        async executeDispatchWave() {
          dispatchStarted();
          await dispatchGate;
          return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
      },
    },
    async ({ engine }) => {
      const dispatchPromise = engine.executeDispatchWave();
      try {
        await dispatchStartedP;
        await assert.rejects(() => engine.runDeltaProbe(), /工作站正忙/);
        const pollRes = await engine.pollFrontierPush();
        assert.deepEqual(pollRes.events, []);
        assert.equal(deltaProbeCalls, 0, "runDeltaProbe must NOT touch egoDriver while dispatch wave is running");
        assert.equal(frontierDrainCalls, 0, "pollFrontierPush must NOT call drainFrontierEvents while dispatch wave is running");
      } finally {
        releaseDispatch();
        await dispatchPromise;
      }
    },
  );
});

void test("P0-3: automatic (non-manual) Doudian riskPaused forbids live probes across runSelfCheck, runDeltaProbe, and pollFrontierPush", async () => {
  await withTempDir("wxtz-p0-3-risk-guard-", async (dir) => {
    for (const kind of ["captcha", "auth_expired"] as const) {
      const forensics = new RiskForensicsStore({ incidentsDir: path.join(dir, `incidents-${kind}`) });
      let probeSessionCalls = 0;
      let deltaProbeCalls = 0;
      let frontierDrainCalls = 0;

      const cloud = makeMockCloud({
        "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
        "admin.systemHealthCheck": () => ({ status: "green", checks: {} }),
        "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      });

      const transport = makeTransport({
        async runDeltaProbe() {
          deltaProbeCalls++;
          return makeDeltaProbe();
        },
        async drainFrontierEvents() {
          frontierDrainCalls++;
          return { installed: true, wsReadyState: 1, events: [] };
        },
      });
      const egoDriver = new DoudianEgoCdpDriver({ transport, cloud });
      egoDriver.probeSessionAndAddressBook = async () => {
        probeSessionCalls++;
        return {
          pageUrl: "https://fxg.jinritemai.com/ffa/mshop/address-list",
          finalUrl: "https://fxg.jinritemai.com/ffa/mshop/address-list",
          authRedirected: false,
          captchaDetected: false,
          addressBook: { normalAddressCount: 5, addAddressBlockedToday: false, addresses: [] },
        };
      };

      const originalPausedAt = 1_765_000_111_000;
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
            kind,
            source: "doudian",
            reason: kind === "captcha" ? "页面滑块验证" : "登录态失效跳转登录页",
            pausedAt: originalPausedAt,
          },
        },
        async ({ engine }) => {
          const incidentsBefore = forensics.listRecentIncidents().length;

          const reportLight = await engine.runSelfCheck({ mode: "light" });
          const reportForced = await engine.runSelfCheck({ mode: "light", force: true });

          assert.equal(reportLight.status, "red");
          assert.equal(reportForced.status, "red");
          assert.equal(probeSessionCalls, 0, `kind=${kind}: runSelfCheck must make 0 calls to probeSessionAndAddressBook`);
          assert.equal(
            engine.getSnapshot().riskPaused?.pausedAt,
            originalPausedAt,
            `kind=${kind}: runSelfCheck must preserve original pausedAt untouched`,
          );
          assert.equal(
            forensics.listRecentIncidents().length,
            incidentsBefore,
            `kind=${kind}: runSelfCheck must emit 0 duplicate forensic incidents`,
          );

          await assert.rejects(() => engine.runDeltaProbe(), /RISK_PAUSED/);
          assert.equal(deltaProbeCalls, 0, `kind=${kind}: runDeltaProbe must NOT touch egoDriver under riskPaused`);

          const frontierRes = await engine.pollFrontierPush();
          assert.deepEqual(frontierRes.events, []);
          assert.equal(frontierDrainCalls, 0, `kind=${kind}: pollFrontierPush must make 0 calls to drainFrontierEvents under riskPaused`);
        },
      );
    }
  });
});

void test("WAL card checkpointKey plumbing: DispatchWalStuckError attaches checkpointKey and resolveDispatchWalStuck removes only targeted card", async () => {
  await withEngine(
    {
      initialConfig: {
        cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api",
        cloudAdminToken: "tok_test",
        autopilotEnabled: false,
      },
      adapterOverrides: {
        async executeDispatchWave() {
          const entries = [
            {
              weaverId: "usr_w1",
              weaverNo: "ZJ26108",
              orderIds: ["6948000000000030001"],
              checkpointKey: "reship:pkg_1",
            },
            {
              weaverId: "usr_w1",
              weaverNo: "ZJ26108",
              orderIds: ["6948000000000030002"],
              checkpointKey: "reship:pkg_2",
            },
          ];
          throw new DispatchWalStuckError(entries, "WAL卡单");
        },
      },
    },
    async ({ engine }) => {
      await assert.rejects(() => engine.executeDispatchWave(), DispatchWalStuckError);

      const stuckCards = engine.getSnapshot().exceptions.filter((e) => e.kind === "dispatch_wal_stuck");
      assert.equal(stuckCards.length, 2, "both sibling WAL cards for same weaverId must be recorded with distinct checkpointKeys");
      assert.deepEqual(
        stuckCards.map((c) => c.checkpointKey).sort(),
        ["reship:pkg_1", "reship:pkg_2"],
      );

      // Resolving only reship:pkg_1 keeps reship:pkg_2 intact
      engine.resolveDispatchWalStuck("usr_w1", true, { checkpointKey: "reship:pkg_1" });
      const remaining = engine.getSnapshot().exceptions.filter((e) => e.kind === "dispatch_wal_stuck");
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0]?.checkpointKey, "reship:pkg_2");
      assert.deepEqual(remaining[0]?.orderIds, ["6948000000000030002"]);

      // Resolving remaining card by checkpointKey clears the last WAL card
      engine.resolveDispatchWalStuck("usr_w1", true, { checkpointKey: "reship:pkg_2" });
      assert.equal(engine.getSnapshot().exceptions.filter((e) => e.kind === "dispatch_wal_stuck").length, 0);
    },
  );
});

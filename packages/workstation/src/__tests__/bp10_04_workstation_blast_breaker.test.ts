import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import {
  DEFAULT_WORKSTATION_BLAST_QUOTAS,
  WorkstationBlastBreakerError,
  createWorkstationBlastBreaker,
  evaluateStockCliffProtection,
} from "../engine/blastBreaker.ts";
import { runAutoReshipIfEligibleOp } from "../engine/cruiseAndStockOps.ts";
import { createWorkstationServer } from "../server.ts";
import { loadWorkstationState, saveWorkstationState } from "../stateStore.ts";
import { makeMockCloud, makeTransport, withTempDir } from "./_helpers.ts";

test("BP10-04 WS-1: persistent outbound quotas survive restart and reset after 1h window", async () => {
  await withTempDir("wxtz-bp04-ws-", async (dir) => {
    const statePath = path.join(dir, "state.json");
    let nowMs = Date.parse("2026-12-28T10:00:00+08:00");
    const breaker1 = createWorkstationBlastBreaker({
      statePath,
      nowFn: () => nowMs,
      quotas: {
        dispatch_submit: { maxPerWave: 2, maxPerHour: 3 },
        cancel_pickup: { maxPerWave: 2, maxPerHour: 3 },
        reship: { maxPerWave: 1, maxPerHour: 2 },
      },
    });
    breaker1.consumeQuota({ kind: "dispatch_submit", count: 2, waveUsed: 0, ref: "w1" });
    assert.throws(
      () => breaker1.consumeQuota({ kind: "dispatch_submit", count: 1, waveUsed: 2, ref: "w1_over" }),
      (err: unknown) => err instanceof WorkstationBlastBreakerError && err.window === "wave",
    );

    // Simulate process restart by creating a new breaker backed by the same state.json
    const breaker2 = createWorkstationBlastBreaker({
      statePath,
      nowFn: () => nowMs,
      quotas: {
        dispatch_submit: { maxPerWave: 2, maxPerHour: 3 },
        cancel_pickup: { maxPerWave: 2, maxPerHour: 3 },
        reship: { maxPerWave: 1, maxPerHour: 2 },
      },
    });
    assert.equal(breaker2.getRemainingHourlyQuota("dispatch_submit"), 1);
    breaker2.consumeQuota({ kind: "dispatch_submit", count: 1, waveUsed: 0, ref: "w2" });
    assert.throws(
      () => breaker2.consumeQuota({ kind: "dispatch_submit", count: 1, waveUsed: 0, ref: "w2_over" }),
      (err: unknown) => err instanceof WorkstationBlastBreakerError && err.window === "hour",
    );

    // Advance +61 minutes: rolling 1h window clears
    nowMs += 61 * 60_000;
    assert.equal(breaker2.getRemainingHourlyQuota("dispatch_submit"), 3);

    // Persist downgrade across restart
    const r1 = breaker2.recordReadback({ ok: false, reason: "mismatch 1" });
    assert.equal(r1.shouldDowngrade, false);
    const breaker3 = createWorkstationBlastBreaker({ statePath, nowFn: () => nowMs });
    const r2 = breaker3.recordReadback({ ok: false, reason: "mismatch 2" });
    assert.equal(r2.shouldDowngrade, true);
    const persisted = loadWorkstationState(statePath);
    assert.equal(persisted.config?.autopilotMode, "confirm_once");
    assert.ok(persisted.blastBreaker?.autoDowngradedAt);
  });
});

test("BP10-04 WS-2: stock cliff zeroing protection blocks >=50% zeroing/steep drop with 0 browser writes, exempts tax brake", async () => {
  const prev = { "SKU-A": 10, "SKU-B": 10, "SKU-C": 10, "SKU-D": 10 };
  const cliffRes = evaluateStockCliffProtection({
    targets: [
      { skuCode: "SKU-A", targetStock: 0 },
      { skuCode: "SKU-B", targetStock: 2 },
      { skuCode: "SKU-C", targetStock: 9 },
      { skuCode: "SKU-D", targetStock: 10 },
    ],
    prevTargetBySku: prev,
    taxBrakeHit: false,
  });
  assert.equal(cliffRes.blocked, true);
  assert.equal(cliffRes.droppedCount, 2);
  assert.equal(cliffRes.zeroedCount, 1);

  const taxExempt = evaluateStockCliffProtection({
    targets: [
      { skuCode: "SKU-A", targetStock: 0 },
      { skuCode: "SKU-B", targetStock: 0 },
      { skuCode: "SKU-C", targetStock: 0 },
      { skuCode: "SKU-D", targetStock: 0 },
    ],
    prevTargetBySku: prev,
    taxBrakeHit: true,
  });
  assert.equal(taxExempt.blocked, false);

  const smallCatalog = evaluateStockCliffProtection({
    targets: [
      { skuCode: "SKU-A", targetStock: 0 },
      { skuCode: "SKU-B", targetStock: 0 },
    ],
    prevTargetBySku: { "SKU-A": 10, "SKU-B": 10 },
    taxBrakeHit: false,
  });
  assert.equal(smallCatalog.blocked, false);

  // Full engine integration: fake plan tries to zero all 4 active SKUs -> 0 browser writes
  let browserStockWrites = 0;
  let persistedMode: string | undefined;
  const fakeDriver = new DoudianEgoCdpDriver({
    transport: makeTransport(),
    cloud: makeMockCloud({}),
  });
  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: fakeDriver });
  adapter.syncProductSafeStocks = async () => {
    browserStockWrites++;
    return { driver: "ego_cdp", updated: 4, skippedAligned: 0, readbackMismatches: [], details: [] };
  };
  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { shipPolicy: "single" }, dispatch: { douyinHorizonDays: 5 } }),
    "admin.overview": () => ({ currentMonthSalesFen: 100_000 }),
    "admin.listCatalogStudioAssets": () => ({
      styles: [
        { _id: "SKU-A", doudianProductId: "p1", autoSyncDoudianStock: true },
        { _id: "SKU-B", doudianProductId: "p2", autoSyncDoudianStock: true },
        { _id: "SKU-C", doudianProductId: "p3", autoSyncDoudianStock: true },
        { _id: "SKU-D", doudianProductId: "p4", autoSyncDoudianStock: true },
      ],
      products: [
        { skuCode: "SKU-A", priceFen: 5800 },
        { skuCode: "SKU-B", priceFen: 5800 },
        { skuCode: "SKU-C", priceFen: 5800 },
        { skuCode: "SKU-D", priceFen: 5800 },
      ],
    }),
    "admin.liveSafeStockPlan": () => ({
      "SKU-A": { totalSafeQty: 0, readyStock: 0 },
      "SKU-B": { totalSafeQty: 0, readyStock: 0 },
      "SKU-C": { totalSafeQty: 0, readyStock: 0 },
      "SKU-D": { totalSafeQty: 0, readyStock: 0 },
    }),
  });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver: fakeDriver,
    cloud,
    deferAutostart: true,
    initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", enableFrontierPush: false, enableAutoStockCruise: true },
    initialLastSyncedTargetStockBySku: prev,
    onConfigPersist: (cfg) => { persistedMode = cfg.autopilotMode; },
  });
  try {
    const cliffSync = await engine.runSafeStockCruise();
    assert.equal(browserStockWrites, 0, "cliff protection must perform 0 browser writes");
    assert.ok(cliffSync.readbackMismatches.length === 1 && cliffSync.readbackMismatches[0]!.includes("库存断崖保护"));
    assert.ok(engine.getSnapshot().exceptions.some((e) => e.fallbackXlsxAction === "stock" && e.severity === "critical"));
  } finally {
    engine.dispose();
  }

  // Consecutive readback anomalies auto-downgrade full_auto -> confirm_once
  let mismatchRound = 0;
  adapter.syncProductSafeStocks = async () => {
    mismatchRound++;
    return {
      driver: "ego_cdp", updated: 0, skippedAligned: 0,
      readbackMismatches: [`SKU-A readback mismatch #${mismatchRound}`],
      details: [],
    };
  };
  const cloudSafe = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { shipPolicy: "single" }, dispatch: { douyinHorizonDays: 5 } }),
    "admin.overview": () => ({ currentMonthSalesFen: 100_000 }),
    "admin.listCatalogStudioAssets": () => ({
      styles: [{ _id: "SKU-A", doudianProductId: "p1", autoSyncDoudianStock: true }],
      products: [{ skuCode: "SKU-A", priceFen: 5800 }],
    }),
    "admin.liveSafeStockPlan": () => ({ "SKU-A": { totalSafeQty: 8 } }),
  });
  await withTempDir("wxtz-bp04-downgrade-", async (dir) => {
    const statePath = path.join(dir, "state.json");
    saveWorkstationState(statePath, { config: { autopilotMode: "full_auto" } });
    const eng2 = new WorkstationAutopilotEngine({
      adapter,
      egoDriver: fakeDriver,
      cloud: cloudSafe,
      deferAutostart: true,
      initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", enableFrontierPush: false, enableAutoStockCruise: true },
      onConfigPersist: (cfg) => {
        persistedMode = cfg.autopilotMode;
        saveWorkstationState(statePath, { ...loadWorkstationState(statePath), config: { autopilotMode: cfg.autopilotMode } });
      },
    });
    try {
      await eng2.runSafeStockCruise();
      assert.equal(eng2.getConfig().autopilotMode, "full_auto", "1st readback mismatch should not downgrade yet");
      await eng2.runSafeStockCruise();
      assert.equal(eng2.getConfig().autopilotMode, "confirm_once", "2nd consecutive readback mismatch must auto-downgrade");
      assert.equal(persistedMode, "confirm_once");
      assert.equal(loadWorkstationState(statePath).config?.autopilotMode, "confirm_once");
    } finally {
      eng2.dispose();
    }
  });
});

test("BP11-04 (#154 F04/F05 + server wiring): case-normalized SKU cliff, reship waveUsed cap, and server.ts blastBreaker persistence", async () => {
  // F04: lowercase / mixed-case keys in prevTargetBySku (Record and Map) must NOT bypass stock-cliff protection
  const lowerRecRes = evaluateStockCliffProtection({
    targets: [
      { skuCode: "TZ-A", targetStock: 0 },
      { skuCode: "tz-b", targetStock: 1 },
      { skuCode: "Tz-C", targetStock: 9 },
    ],
    prevTargetBySku: { "tz-a": 10, "TZ-b": 10, "tz-C": 10 },
    taxBrakeHit: false,
  });
  assert.equal(lowerRecRes.blocked, true);
  assert.equal(lowerRecRes.eligibleCount, 3);
  assert.equal(lowerRecRes.droppedCount, 2);

  const lowerMapRes = evaluateStockCliffProtection({
    targets: [
      { skuCode: "TZ-A", targetStock: 0 },
      { skuCode: "TZ-B", targetStock: 0 },
      { skuCode: "TZ-C", targetStock: 8 },
    ],
    prevTargetBySku: new Map([["tz-a", 10], ["tz-b", 10], ["tz-c", 10]]),
    taxBrakeHit: false,
  });
  assert.equal(lowerMapRes.blocked, true);
  assert.equal(lowerMapRes.zeroedCount, 2);

  // F05: runAutoReshipIfEligibleOp enforces maxPerWave (10) both via opts.waveUsed and across intra-wave tasks
  const nowCstPickup = Date.parse("2026-12-28T10:30:00+08:00");
  const maxReshipWave = DEFAULT_WORKSTATION_BLAST_QUOTAS.reship.maxPerWave;
  const makeReshipCtx = () => {
    const exceptions: Array<{ title: string; detail: string; severity: string }> = [];
    const alerts: Array<{ kind: string; message: string }> = [];
    let executedRuns = 0;
    let cancelChecksPassed = 0;
    const ctx = {
      st: {
        config: { autopilotMode: "full_auto", channelDriver: "ego_cdp", cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", doudianShopId: "D1" },
        riskPaused: undefined,
        manualStopped: false,
        exceptions: [],
        activeRunEnvStage: "local",
      },
      deps: {
        nowFn: () => nowCstPickup,
        opts: {
          egoDriver: {
            executeAutoReshipTasks: async (opts?: { assertWriteAllowed?: (action: "cancel_pickup" | "dispatch_submit", weaverNo: string) => void }) => {
              executedRuns++;
              for (let i = 1; i <= maxReshipWave + 1; i++) {
                opts?.assertWriteAllowed?.("cancel_pickup", `ZJ26${String(i).padStart(3, "0")}`);
                cancelChecksPassed++;
              }
              return { attempted: maxReshipWave + 1, reshipped: maxReshipWave + 1, alreadyPickedUp: 0, failed: 0, details: [] };
            },
          },
        },
      },
      isAborting: () => false,
      ensureCloudEnvStageResolved: async () => undefined,
      ensureLiveShopIdentity: async () => undefined,
      getCloudEnvStage: () => "local",
      assertEngineWriteAllowed: () => undefined,
      clearResolvedDispatchWalCardsIfDiskClean: () => undefined,
      log: () => undefined,
      pushException: (e: { title: string; detail: string; severity: string }) => { exceptions.push(e); },
      notifyHumanAlert: (kind: string, _t: string, message: string) => { alerts.push({ kind, message }); },
      emit: () => undefined,
    };
    return { ctx, exceptions, alerts, getExecutedRuns: () => executedRuns, getCancelChecksPassed: () => cancelChecksPassed };
  };

  // Explicit waveUsed === maxPerWave blocks before running driver
  const preBlocked = makeReshipCtx();
  const rPre = await runAutoReshipIfEligibleOp(preBlocked.ctx as never, "full_auto", undefined, { waveUsed: maxReshipWave });
  assert.equal(rPre, null);
  assert.equal(preBlocked.getExecutedRuns(), 0);
  assert.ok(preBlocked.exceptions.some((e) => e.severity === "critical" && e.title.includes("熔断")));
  assert.ok(preBlocked.alerts.some((a) => a.kind === "reship_blast_breaker" && a.message.includes("单波次上限")));

  // Single wave with maxPerWave + 1 tasks stops on the 11th task
  const intraWave = makeReshipCtx();
  const rIntra = await runAutoReshipIfEligibleOp(intraWave.ctx as never, "full_auto");
  assert.equal(rIntra, null);
  assert.equal(intraWave.getCancelChecksPassed(), maxReshipWave, "11th reship task in same wave must be blocked by maxPerWave");
  assert.ok(intraWave.alerts.some((a) => a.kind === "reship_blast_breaker" && a.message.includes("单波次上限")));

  // server.ts wires createFileBlastBreakerPersistence + onBlastBreakerStatePersist and survives restart & updateConfig
  await withTempDir("wxtz-bp11-04-srv-", async (dir) => {
    const statePath = path.join(dir, "state.json");
    const cloudSafe = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { shipPolicy: "single" }, dispatch: { douyinHorizonDays: 5 } }),
      "admin.overview": () => ({ currentMonthSalesFen: 100_000 }),
      "admin.listCatalogStudioAssets": () => ({
        styles: [{ _id: "SKU-S1", doudianProductId: "p1", autoSyncDoudianStock: true }],
        products: [{ skuCode: "SKU-S1", priceFen: 5800 }],
      }),
      "admin.liveSafeStockPlan": () => ({ "SKU-S1": { totalSafeQty: 8 } }),
    });
    const ws1 = createWorkstationServer({
      statePath,
      cloudClient: cloudSafe,
      transport: makeTransport(),
      nowFn: () => nowCstPickup,
      deferAutostart: true,
      initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", enableFrontierPush: false },
    });
    ws1.adapter.syncProductSafeStocks = async () => ({
      driver: "ego_cdp", updated: 0, skippedAligned: 0, readbackMismatches: ["SKU-S1 mismatch"], details: [],
    });
    try {
      await ws1.engine.runSafeStockCruise();
      assert.equal(loadWorkstationState(statePath).blastBreaker?.consecutiveReadbackFailures, 1);
      // Subsequent persistNow (via updateConfig) must NOT wipe persisted blastBreaker
      ws1.engine.updateConfig({ syncIntervalMin: 25 }, { deferSideEffects: true });
      assert.equal(loadWorkstationState(statePath).blastBreaker?.consecutiveReadbackFailures, 1);
    } finally {
      await ws1.closeTransport();
    }

    // Restart server backed by same statePath: 2nd mismatch must immediately auto-downgrade
    const ws2 = createWorkstationServer({
      statePath,
      cloudClient: cloudSafe,
      transport: makeTransport(),
      nowFn: () => nowCstPickup + 60_000,
      deferAutostart: true,
    });
    ws2.adapter.syncProductSafeStocks = async () => ({
      driver: "ego_cdp", updated: 0, skippedAligned: 0, readbackMismatches: ["SKU-S1 mismatch 2"], details: [],
    });
    try {
      await ws2.engine.runSafeStockCruise();
      assert.equal(ws2.engine.getConfig().autopilotMode, "confirm_once");
      assert.equal(loadWorkstationState(statePath).config?.autopilotMode, "confirm_once");
      assert.ok(loadWorkstationState(statePath).blastBreaker?.autoDowngradedAt);
    } finally {
      await ws2.closeTransport();
    }
  });
});

import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import {
  WorkstationBlastBreakerError,
  createWorkstationBlastBreaker,
  evaluateStockCliffProtection,
} from "../engine/blastBreaker.ts";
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

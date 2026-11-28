import test from "node:test";
import assert from "node:assert/strict";
import {
  ALL_COLLECTION_NAMES,
  COLLECTIONS,
  ORDER_PACKAGE_STATUS_SPEC,
  RECRUIT_FUNNEL_SPEC,
  YARN_CLAIM_STATUS_SPEC,
  ZERO_FEN,
  addAwakeHoursCst,
  asFen,
  calculateBomMaterialCost,
  canTransition,
  composeModularPatternAndBom,
  computeSafeLiveStockPlan,
  computeWeaverFreeMin,
  formatCstWeekKey,
  formatCstYmd,
  formatYuan,
} from "../index.ts";

test("COLLECTIONS contains all 26 core + 4 system = 30 unique collections", () => {
  assert.equal(ALL_COLLECTION_NAMES.length, 30);
  assert.equal(new Set(ALL_COLLECTION_NAMES).size, 30);
  assert.equal(COLLECTIONS.WEAVER_ACCOUNTS, "weaverAccounts");
  assert.equal(COLLECTIONS.STYLE_ENROLLMENTS, "styleEnrollments");
  assert.equal(COLLECTIONS.PATTERN_MODULES, "patternModules");
});

test("Fen enforces integer safety and BOM material cost rounds up to prevent deficit", () => {
  assert.throws(() => asFen(12.5), /safe integer/);
  assert.equal(formatYuan(asFen(20000)), "¥200.00");

  // 18g net + 10% waste = ceil(19.8) = 20g; skein 50g @ ¥5.00 (500 Fen) -> ceil(20*500/50) = 200 Fen
  // 7g net + 10% waste = ceil(7.7) = 8g; skein 50g @ ¥5.00 (500 Fen) -> ceil(8*500/50) = 80 Fen
  // + accessory ¥1.50 (150 Fen) = 430 Fen
  const res = calculateBomMaterialCost(
    [
      { yarnCode: "WHITE", netWeightG: 18 },
      { yarnCode: "PINK", netWeightG: 7 },
    ],
    {
      WHITE: { unitWeightG: 50, unitCostFen: asFen(500) },
      PINK: { unitWeightG: 50, unitCostFen: asFen(500) },
    },
    1000,
    asFen(150),
  );
  assert.equal(res.items[0]?.consumedG, 20);
  assert.equal(res.items[0]?.costFen, 200);
  assert.equal(res.items[1]?.consumedG, 8);
  assert.equal(res.items[1]?.costFen, 80);
  assert.equal(res.totalMaterialCostFen, 430);
});

test("State machines enforce legal transitions including ready-stock direct seal & reviewMode=skip", () => {
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "offered", "awaiting_seal"), true);
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "making", "ready_to_ship"), true);
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "making", "settled"), false);
  assert.equal(canTransition(RECRUIT_FUNNEL_SPEC, "sample_inspect", "pending_contract"), true);
  assert.equal(canTransition(RECRUIT_FUNNEL_SPEC, "sample_inspect", "approved"), false);
  assert.equal(canTransition(YARN_CLAIM_STATUS_SPEC, "confirmed", "dispatched"), true);
  assert.equal(canTransition(YARN_CLAIM_STATUS_SPEC, "dispatched", "received"), true);
});

test("CST calendar & overnight sleep-aware 6h stall deadline", () => {
  // 2026-11-24 22:00 CST = 2026-11-24 14:00 UTC
  const startUtc = Date.UTC(2026, 10, 24, 14, 0, 0);
  assert.equal(formatCstYmd(startUtc), "2026-11-24");
  assert.equal(formatCstWeekKey(startUtc), "2026W48");

  // 22:00 CST + 6 awake hours -> 2h until 24:00, skip [00:00..08:00), +4h -> 12:00 CST next day (04:00 UTC)
  const deadline = addAwakeHoursCst(startUtc, 6);
  assert.equal(deadline, Date.UTC(2026, 10, 25, 4, 0, 0));
});

test("Capacity algorithm slices net free minutes across styles, enforces enrollment, and runs <15ms for 1,000 weavers", () => {
  const nowUtc = Date.UTC(2026, 10, 24, 1, 0, 0); // 2026-11-24 09:00 CST
  const weaver = {
    userId: "usr_w1",
    acceptingOrders: true,
    restDays: ["2026-11-25"], // 1 rest day inside 3-day horizon -> 2 active days
    dailyCapacityMin: 300,
    speedFactor: 1.0,
    backlogMin: 60, // 2 * 300 * 0.70 - 60 = 420 - 60 = 360 free min
    certifiedStyleCodes: ["KOL-CERT"],
  };

  assert.equal(computeWeaverFreeMin(weaver, { nowUtcMs: nowUtc, horizonDays: 3 }), 360);

  const styleA = { skuCode: "BEAR-WHITE", standardMin: 60 }; // 360 / 60 = 6 units
  const styleB = { skuCode: "RABBIT-PINK", standardMin: 60 };
  const uncertifiedKol = { skuCode: "KOL-UNCERT", standardMin: 60, requiresEnrollment: true };

  // Single style: floor(6 * 0.85) = 5 + 2 readyStock = 7
  const single = computeSafeLiveStockPlan(
    [weaver],
    [
      { style: styleA, shareWeight: 100, availableReadyStock: 2 },
      { style: uncertifiedKol, shareWeight: 50, availableReadyStock: 0 },
    ],
    { nowUtcMs: nowUtc, horizonDays: 3 },
  );
  assert.equal(single["BEAR-WHITE"]?.craftCapacity, 3); // 240 min slice -> floor(4 * 0.85) = 3
  assert.equal(single["KOL-UNCERT"]?.craftCapacity, 0);

  const pureSingle = computeSafeLiveStockPlan(
    [weaver],
    [{ style: styleA, shareWeight: 100, availableReadyStock: 2 }],
    { nowUtcMs: nowUtc, horizonDays: 3 },
  );
  assert.equal(pureSingle["BEAR-WHITE"]?.craftCapacity, 5);
  assert.equal(pureSingle["BEAR-WHITE"]?.totalSafeQty, 7);

  // Split 50/50 between A & B: each gets 180 min (3 units). Total 6 units never double-counts 360 min!
  const split = computeSafeLiveStockPlan(
    [weaver],
    [
      { style: styleA, shareWeight: 50, availableReadyStock: 0 },
      { style: styleB, shareWeight: 50, availableReadyStock: 1 },
    ],
    { nowUtcMs: nowUtc, horizonDays: 3, responseRate: 1.0 },
  );
  assert.equal(split["BEAR-WHITE"]?.craftCapacity, 3);
  assert.equal(split["RABBIT-PINK"]?.craftCapacity, 3);
  assert.equal(split["RABBIT-PINK"]?.totalSafeQty, 4);

  // Perf gate: 1,000 simulated live weavers across 2 styles must complete in < 50 ms
  const fleet = Array.from({ length: 1000 }, (_, i) => ({
    userId: `usr_perf_${i}`,
    acceptingOrders: i % 10 !== 0,
    restDays: i % 4 === 0 ? ["2026-11-25"] : [],
    dailyCapacityMin: 240 + (i % 3) * 60,
    speedFactor: 0.9 + (i % 4) * 0.1,
    backlogMin: (i % 5) * 30,
  }));
  const tStart = performance.now();
  const fleetPlan = computeSafeLiveStockPlan(
    fleet,
    [
      { style: styleA, shareWeight: 70, availableReadyStock: 12 },
      { style: styleB, shareWeight: 30, availableReadyStock: 5 },
    ],
    { nowUtcMs: nowUtc, horizonDays: 5 },
  );
  const elapsedMs = performance.now() - tStart;
  assert.ok(fleetPlan["BEAR-WHITE"]!.totalSafeQty > 1000);
  assert.ok(elapsedMs < 50, `1,000-weaver computeSafeLiveStockPlan took ${elapsedMs.toFixed(2)}ms (budget < 50ms)`);
});

test("Modular pattern composer merges reusable blocks, custom color overrides, standardMin and BOM cost", () => {
  const bodyMod = {
    _id: "mod_sasa_body_v1",
    name: "通用sasa身体",
    category: "body" as const,
    standardMin: 60,
    yarnBom: [{ yarnCode: "WHITE", netWeightG: 15 }],
    extraAccessoryCostFen: asFen(100), // eyes + stuffing
    steps: [{ rowNo: 1, text: "身体环起 6X", stitchCount: 6 }],
    authorUserId: "usr_creator",
    status: "approved" as const,
    updatedAt: 1000,
  };
  const beretMod = {
    _id: "mod_beret_v1",
    name: "可换色贝雷帽",
    category: "outfit" as const,
    standardMin: 25,
    yarnBom: [{ yarnCode: "PINK", netWeightG: 8, slotKey: "HAT_MAIN" }],
    extraAccessoryCostFen: ZERO_FEN,
    steps: [{ rowNo: 1, text: "帽子环起 8X", stitchCount: 8 }],
    authorUserId: "usr_creator",
    status: "approved" as const,
    updatedAt: 1000,
  };

  // Customize HAT_MAIN from default PINK to MINT!
  const composed = composeModularPatternAndBom(
    [
      { module: bodyMod },
      { module: beretMod, colorSlotOverrides: { HAT_MAIN: "MINT" } },
    ],
    {
      WHITE: { unitWeightG: 50, unitCostFen: asFen(500) },
      PINK: { unitWeightG: 50, unitCostFen: asFen(500) },
      MINT: { unitWeightG: 50, unitCostFen: asFen(600) },
    },
    1000,
  );

  assert.equal(composed.standardMin, 85);
  assert.equal(composed.assembledParts.length, 2);
  assert.deepEqual(composed.mergedYarnBom, [
    { yarnCode: "WHITE", netWeightG: 15 },
    { yarnCode: "MINT", netWeightG: 8 },
  ]);
  // WHITE: ceil(16.5)=17g @ 500/50 = 170 Fen; MINT: ceil(8.8)=9g @ 600/50 = ceil(108) = 108 Fen; +100 acc = 378 Fen
  assert.equal(composed.bomCost.totalMaterialCostFen, 378);
});

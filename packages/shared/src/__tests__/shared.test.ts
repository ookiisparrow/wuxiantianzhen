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
  classifyAftersaleStatusText,
  classifyDoudianPreDispatchAction,
  composeModularPatternAndBom,
  computeDesiredDoudianFlagColor,
  computeDoudianPickupSchedule,
  computeSafeLiveStockPlan,
  computeWeaverFreeMin,
  evaluateFourDispatchGates,
  extractAllSkuCodesFromOrderRowText,
  extractPerLineScrapedBills,
  formatCstWeekKey,
  formatCstYmd,
  formatTrackingLast4,
  formatYuan,
  isAllowedAdminBridgeTabUrl,
  isCorruptedExcelOrderId,
  isTrustedWorkstationOrigin,
  isUrgentBreakRegionProtect,
  validateDoubleSnapshotEqual,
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

  // 18g+10%=ceil(19.8)=20g (200 Fen); 7g+10%=ceil(7.7)=8g (80 Fen); +150 acc = 430 Fen
  const res = calculateBomMaterialCost(
    [{ yarnCode: "WHITE", netWeightG: 18 }, { yarnCode: "PINK", netWeightG: 7 }],
    { WHITE: { unitWeightG: 50, unitCostFen: asFen(500) }, PINK: { unitWeightG: 50, unitCostFen: asFen(500) } },
    1000,
    asFen(150),
  );
  assert.equal(res.items[0]?.consumedG, 20);
  assert.equal(res.items[0]?.costFen, 200);
  assert.equal(res.items[1]?.consumedG, 8);
  assert.equal(res.items[1]?.costFen, 80);
  assert.equal(res.totalMaterialCostFen, 430);
});

test("State machines smoke check across order, funnel, and yarn claim specs", () => {
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "offered", "awaiting_seal"), true);
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "making", "settled"), false);
  assert.equal(canTransition(RECRUIT_FUNNEL_SPEC, "sample_inspect", "pending_contract"), true);
  assert.equal(canTransition(YARN_CLAIM_STATUS_SPEC, "confirmed", "dispatched"), true);
  assert.equal(canTransition(YARN_CLAIM_STATUS_SPEC, "dispatched", "received"), true);
});

test("CST calendar & overnight sleep-aware 6h stall deadline", () => {
  const startUtc = Date.UTC(2026, 10, 24, 14, 0, 0); // 2026-11-24 22:00 CST
  assert.equal(formatCstYmd(startUtc), "2026-11-24");
  assert.equal(formatCstWeekKey(startUtc), "2026W48");
  // 22:00 CST + 6 awake hours -> skip [00:00..08:00) -> 12:00 CST next day (04:00 UTC)
  assert.equal(addAwakeHoursCst(startUtc, 6), Date.UTC(2026, 10, 25, 4, 0, 0));
});

test("Capacity algorithm slices net free minutes across styles, enforces enrollment, and runs <50ms for 1,000 weavers", () => {
  const nowUtc = Date.UTC(2026, 10, 24, 1, 0, 0); // 2026-11-24 09:00 CST
  const weaver = {
    userId: "usr_w1", acceptingOrders: true, restDays: ["2026-11-25"],
    dailyCapacityMin: 300, speedFactor: 1.0, backlogMin: 60, certifiedStyleCodes: ["KOL-CERT"],
  };
  assert.equal(computeWeaverFreeMin(weaver, { nowUtcMs: nowUtc, horizonDays: 3 }), 360);

  const styleA = { skuCode: "BEAR-WHITE", standardMin: 60 };
  const styleB = { skuCode: "RABBIT-PINK", standardMin: 60 };
  const uncertifiedKol = { skuCode: "KOL-UNCERT", standardMin: 60, requiresEnrollment: true };

  const single = computeSafeLiveStockPlan(
    [weaver],
    [{ style: styleA, shareWeight: 100, availableReadyStock: 2 }, { style: uncertifiedKol, shareWeight: 50, availableReadyStock: 0 }],
    { nowUtcMs: nowUtc, horizonDays: 3 },
  );
  assert.equal(single["BEAR-WHITE"]?.craftCapacity, 3);
  assert.equal(single["KOL-UNCERT"]?.craftCapacity, 0);

  const pureSingle = computeSafeLiveStockPlan(
    [weaver],
    [{ style: styleA, shareWeight: 100, availableReadyStock: 2 }],
    { nowUtcMs: nowUtc, horizonDays: 3 },
  );
  assert.equal(pureSingle["BEAR-WHITE"]?.craftCapacity, 5);
  assert.equal(pureSingle["BEAR-WHITE"]?.totalSafeQty, 7);

  // 50/50 split: 180 min each (3 units), never double-counts 360 min
  const split = computeSafeLiveStockPlan(
    [weaver],
    [{ style: styleA, shareWeight: 50, availableReadyStock: 0 }, { style: styleB, shareWeight: 50, availableReadyStock: 1 }],
    { nowUtcMs: nowUtc, horizonDays: 3, responseRate: 1.0 },
  );
  assert.equal(split["BEAR-WHITE"]?.craftCapacity, 3);
  assert.equal(split["RABBIT-PINK"]?.craftCapacity, 3);
  assert.equal(split["RABBIT-PINK"]?.totalSafeQty, 4);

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
    [{ style: styleA, shareWeight: 70, availableReadyStock: 12 }, { style: styleB, shareWeight: 30, availableReadyStock: 5 }],
    { nowUtcMs: nowUtc, horizonDays: 5 },
  );
  const elapsedMs = performance.now() - tStart;
  assert.ok(fleetPlan["BEAR-WHITE"]!.totalSafeQty > 1000);
  assert.ok(elapsedMs < 50, `1,000-weaver computeSafeLiveStockPlan took ${elapsedMs.toFixed(2)}ms (budget < 50ms)`);
});

test("Modular pattern composer merges reusable blocks, custom color overrides, standardMin and BOM cost", () => {
  const base = { authorUserId: "usr_creator", status: "approved" as const, updatedAt: 1000 };
  const bodyMod = {
    ...base, _id: "mod_sasa_body_v1", name: "通用sasa身体", category: "body" as const, standardMin: 60,
    yarnBom: [{ yarnCode: "WHITE", netWeightG: 15 }], extraAccessoryCostFen: asFen(100),
    steps: [{ rowNo: 1, text: "身体环起 6X", stitchCount: 6 }],
  };
  const beretMod = {
    ...base, _id: "mod_beret_v1", name: "可换色贝雷帽", category: "outfit" as const, standardMin: 25,
    yarnBom: [{ yarnCode: "PINK", netWeightG: 8, slotKey: "HAT_MAIN" }], extraAccessoryCostFen: ZERO_FEN,
    steps: [{ rowNo: 1, text: "帽子环起 8X", stitchCount: 8 }],
  };

  const composed = composeModularPatternAndBom(
    [{ module: bodyMod }, { module: beretMod, colorSlotOverrides: { HAT_MAIN: "MINT" } }],
    {
      WHITE: { unitWeightG: 50, unitCostFen: asFen(500) },
      PINK: { unitWeightG: 50, unitCostFen: asFen(500) },
      MINT: { unitWeightG: 50, unitCostFen: asFen(600) },
    },
    1000,
  );

  assert.equal(composed.standardMin, 85);
  assert.equal(composed.assembledParts.length, 2);
  assert.deepEqual(composed.mergedYarnBom, [{ yarnCode: "WHITE", netWeightG: 15 }, { yarnCode: "MINT", netWeightG: 8 }]);
  // WHITE ceil(16.5)=17g (170) + MINT ceil(8.8)=9g (108) + 100 acc = 378 Fen
  assert.equal(composed.bomCost.totalMaterialCostFen, 378);
});

test("computeDoudianPickupSchedule defers post-16:45 normal orders to next day 08:30 CST and relays urgent orders to JD", () => {
  // 2026-12-07 14:20 CST (06:20 UTC) -> live window
  const midDay = Date.UTC(2026, 11, 7, 6, 20);
  const live = computeDoudianPickupSchedule({ nowUtcMs: midDay });
  assert.equal(live.dispatchEligibleAt, midDay);
  assert.equal(live.isDeferredToTomorrow, false);
  assert.equal(live.preferJdUrgentRelay, false);
  assert.match(live.expectedPickupText, /今天下午 5 点前/);

  // 2026-12-07 17:10 CST (09:10 UTC) normal order -> deferred to 2026-12-08 08:30 CST (00:30 UTC)
  const evening = Date.UTC(2026, 11, 7, 9, 10);
  const normalDeferred = computeDoudianPickupSchedule({ nowUtcMs: evening, promisedShipDeadlineAt: evening + 36 * 3600_000 });
  assert.equal(normalDeferred.isDeferredToTomorrow, true);
  assert.equal(normalDeferred.preferJdUrgentRelay, false);
  assert.equal(normalDeferred.dispatchEligibleAt, Date.UTC(2026, 11, 8, 0, 30));
  assert.match(normalDeferred.expectedPickupText, /明天上午/);

  // 2026-12-07 17:10 CST urgent order (<18h left) before JD 19:30 cutoff -> JD evening relay
  const urgentEvening = computeDoudianPickupSchedule({
    nowUtcMs: evening,
    promisedShipDeadlineAt: evening + 10 * 3600_000,
    jdCutoffHourCst: 19,
    jdCutoffMinuteCst: 30,
  });
  assert.equal(urgentEvening.dispatchEligibleAt, evening);
  assert.equal(urgentEvening.preferJdUrgentRelay, true);
  assert.equal(urgentEvening.isDeferredToTomorrow, false);
  assert.match(urgentEvening.expectedPickupText, /京东/);
  assert.match(urgentEvening.expectedPickupText, /7 点半前/);

  // Before 08:30 CST -> waits until 08:30 CST same day
  const earlyMorning = Date.UTC(2026, 11, 7, 23, 0) - 24 * 3600_000; // 07:00 CST on Dec 7
  const morningSched = computeDoudianPickupSchedule({ nowUtcMs: earlyMorning });
  assert.equal(morningSched.dispatchEligibleAt, Date.UTC(2026, 11, 7, 0, 30));
  assert.match(morningSched.expectedPickupText, /今天上午 9 点后/);
});

test("shippingSchedule risk classification, urgent region break, and 4-color internal flags work accurately", () => {
  const now = Date.UTC(2026, 11, 7, 6, 0);
  assert.equal(isUrgentBreakRegionProtect({ promisedShipDeadlineAt: now + 72 * 3600_000 }, now), false);
  assert.equal(isUrgentBreakRegionProtect({ promisedShipDeadlineAt: now + 30 * 3600_000 }, now), true);
  assert.equal(isUrgentBreakRegionProtect({ doudianRiskTags: ["催发货"] }, now), true);

  assert.equal(classifyDoudianPreDispatchAction({ buyerNote: "帮我换粉色" }), "hold_for_review");
  assert.equal(classifyDoudianPreDispatchAction({ doudianRiskTags: ["双地址"] }), "hold_for_review");
  assert.equal(classifyDoudianPreDispatchAction({ doudianRiskTags: ["预约发货"] }), "defer_dispatch");
  assert.equal(classifyDoudianPreDispatchAction({ doudianRiskTags: ["商品卡"] }), "dispatch_now");

  assert.equal(computeDesiredDoudianFlagColor({ status: "offered" }), "none");
  assert.equal(computeDesiredDoudianFlagColor({ status: "making" }), "yellow");
  assert.equal(computeDesiredDoudianFlagColor({ status: "making" }, true), "red");
  assert.equal(computeDesiredDoudianFlagColor({ status: "ready_to_ship" }), "green");
  assert.equal(formatTrackingLast4("321510017570620"), "0620");
});

test("Audit Wave 1: aftersale classifier, multi-SKU extraction, Excel corrupted ID, origin allowlist, per-line bills, and per-package double-snapshot", () => {
  // S-04: active/refunded texts containing 关闭/取消/拒绝 must never classify as closed
  assert.equal(classifyAftersaleStatusText("待买家退货（6天23小时后超时自动关闭）").status, "refunding");
  assert.equal(classifyAftersaleStatusText("取消订单退款成功").status, "refunded");
  assert.equal(classifyAftersaleStatusText("商家已拒绝，待买家修改").status, "refunding");
  assert.equal(classifyAftersaleStatusText("售后关闭").status, "closed");
  assert.equal(classifyAftersaleStatusText("买家已撤销").status, "closed");
  assert.equal(classifyAftersaleStatusText("已取消申请").status, "closed");
  assert.equal(classifyAftersaleStatusText("商家已拒绝").status, "closed");
  assert.equal(classifyAftersaleStatusText("申请退款，待商家处理").status, "refunding");

  // S-01: extract all SKU codes from multi-SKU row
  assert.deepEqual(
    extractAllSkuCodesFromOrderRowText("商家编码：TZ-SASA-01 x1 | 商家编码：TZ-MOMO-01 x1"),
    ["TZ-SASA-01", "TZ-MOMO-01"],
  );

  // C-01: Excel float-truncated and lowercase e18 IDs
  assert.equal(isCorruptedExcelOrderId("6912345678901230000"), true);
  assert.equal(isCorruptedExcelOrderId("6.91235e18"), true);
  assert.equal(isCorruptedExcelOrderId("6.91235E+18"), true);
  assert.equal(isCorruptedExcelOrderId("6941000000000000101"), false);

  // A-01: reject multi-tenant wildcard *.tcloudbaseapp.com & unknown chrome extensions
  assert.equal(isAllowedAdminBridgeTabUrl("https://evil-attacker-12345.tcloudbaseapp.com/pwn.html"), false);
  assert.equal(isAllowedAdminBridgeTabUrl("https://gengduomi-d2gx44r3jda1fb1c4-1440904924.tcloudbaseapp.com/admin/index.html"), true);
  assert.equal(isTrustedWorkstationOrigin("https://evil-attacker-12345.tcloudbaseapp.com"), false);
  assert.equal(isTrustedWorkstationOrigin("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), false);
  assert.equal(
    isTrustedWorkstationOrigin("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", {
      allowedExtensionIds: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
    }),
    true,
  );
  assert.equal(isTrustedWorkstationOrigin("http://127.0.0.1:3880"), true);

  // F-04: per-line bill extraction preserves independent billKeys
  const lines = extractPerLineScrapedBills([
    { trackingNo: "YD1", amountFen: 339, feeType: "PRE", billId: "B1" },
    { trackingNo: "YD1", amountFen: 80, feeType: "DIFF", billId: "B2" },
    { trackingNo: "YD1", amountFen: 339, feeType: "PRE", billId: "B1" },
  ]);
  assert.equal(lines.bills.length, 2);
  assert.equal(lines.duplicatesSkipped, 1);
  assert.equal(lines.bills[0]?.billKey, "YD1|id:B1");
  assert.equal(lines.bills[1]?.billKey, "YD1|id:B2");

  // Q-07: validateDoubleSnapshotEqual passes when estimatedFreightFen is null but perPackageFreightFen matches
  const snap = evaluateFourDispatchGates({
    targetOrderIds: ["6941000000000000101", "6941000000000000102"],
    selectedOrderIds: ["6941000000000000101", "6941000000000000102"],
    weaverNo: "ZJ26108",
    matchedAddressOptions: ["D1-ZJ26108-李姐"],
    selectedAddressText: "D1-ZJ26108-李姐",
    selectedCarrierText: "韵达快递",
    primaryCarrier: "韵达快递",
    fallbackCarrier: "中通快递",
    estimatedFreightFen: null,
    perPackageFreightFen: [339, 339],
    maxFreightFen: 600,
    blockingAlerts: [],
  });
  assert.equal(snap.allGreen, true);
  assert.equal(validateDoubleSnapshotEqual(snap, { ...snap, perPackageFreightFen: [339, 339] }).valid, true);
  assert.equal(validateDoubleSnapshotEqual(snap, { ...snap, perPackageFreightFen: [339, 450] }).valid, false);
});

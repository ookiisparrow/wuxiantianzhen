import test from "node:test";
import assert from "node:assert/strict";
import { ALL_COLLECTION_NAMES, COLLECTIONS, ORDER_PACKAGE_STATUS_SPEC, RECRUIT_FUNNEL_SPEC, YARN_CLAIM_STATUS_SPEC, ZERO_FEN, addAwakeHoursCst, asFen, calculateBomMaterialCost, canTransition, classifyAftersaleStatusText, classifyDoudianPreDispatchAction, composeModularPatternAndBom, computeDesiredDoudianFlagColor, computeDoudianPickupSchedule, computeSafeLiveStockPlan, computeWeaverFreeMin, evaluateFourDispatchGates, extractAllSkuCodesFromOrderRowText, extractPerLineScrapedBills, formatCstWeekKey, formatCstYmd, formatTrackingLast4, formatYuan, isAllowedAdminBridgeTabUrl, isCorruptedExcelOrderId, isTrustedCloudbaseHostname, isTrustedWorkstationOrigin, isUrgentBreakRegionProtect, parseDouyinCsvText, validateDoubleSnapshotEqual } from "../index.ts";

test("COLLECTIONS contains all 26 core + 4 system = 30 unique collections", () => {
  assert.deepEqual([ALL_COLLECTION_NAMES.length, new Set(ALL_COLLECTION_NAMES).size, COLLECTIONS.WEAVER_ACCOUNTS, COLLECTIONS.STYLE_ENROLLMENTS, COLLECTIONS.PATTERN_MODULES], [30, 30, "weaverAccounts", "styleEnrollments", "patternModules"]);
});

test("Fen enforces integer safety and BOM material cost rounds up to prevent deficit", () => {
  assert.throws(() => asFen(12.5), /safe integer/);
  assert.equal(formatYuan(asFen(20000)), "¥200.00");
  const res = calculateBomMaterialCost(
    [{ yarnCode: "WHITE", netWeightG: 18 }, { yarnCode: "PINK", netWeightG: 7 }],
    { WHITE: { unitWeightG: 50, unitCostFen: asFen(500) }, PINK: { unitWeightG: 50, unitCostFen: asFen(500) } },
    1000, asFen(150),
  );
  assert.deepEqual([res.items[0]?.consumedG, res.items[0]?.costFen, res.items[1]?.consumedG, res.items[1]?.costFen, res.totalMaterialCostFen], [20, 200, 8, 80, 430]);
});

test("State machines smoke check across order, funnel, and yarn claim specs", () => {
  assert.deepEqual([
    canTransition(ORDER_PACKAGE_STATUS_SPEC, "offered", "awaiting_seal"),
    canTransition(ORDER_PACKAGE_STATUS_SPEC, "making", "settled"),
    canTransition(RECRUIT_FUNNEL_SPEC, "sample_inspect", "pending_contract"),
    canTransition(YARN_CLAIM_STATUS_SPEC, "confirmed", "dispatched"),
    canTransition(YARN_CLAIM_STATUS_SPEC, "dispatched", "received"),
  ], [true, false, true, true, true]);
});

test("CST calendar & overnight sleep-aware 6h stall deadline", () => {
  const startUtc = Date.UTC(2026, 10, 24, 14, 0, 0);
  assert.deepEqual([formatCstYmd(startUtc), formatCstWeekKey(startUtc), addAwakeHoursCst(startUtc, 6)], ["2026-11-24", "2026W48", Date.UTC(2026, 10, 25, 4, 0, 0)]);
});

test("Capacity algorithm slices net free minutes across styles, enforces enrollment, and runs <50ms for 1,000 weavers", () => {
  const nowUtc = Date.UTC(2026, 10, 24, 1, 0, 0);
  const weaver = { userId: "usr_w1", acceptingOrders: true, restDays: ["2026-11-25"], dailyCapacityMin: 300, speedFactor: 1.0, backlogMin: 60, certifiedStyleCodes: ["KOL-CERT"] };
  assert.equal(computeWeaverFreeMin(weaver, { nowUtcMs: nowUtc, horizonDays: 3 }), 360);
  const styleA = { skuCode: "BEAR-WHITE", standardMin: 60 };
  const styleB = { skuCode: "RABBIT-PINK", standardMin: 60 };
  const single = computeSafeLiveStockPlan([weaver], [{ style: styleA, shareWeight: 100, availableReadyStock: 2 }, { style: { skuCode: "KOL-UNCERT", standardMin: 60, requiresEnrollment: true }, shareWeight: 50, availableReadyStock: 0 }], { nowUtcMs: nowUtc, horizonDays: 3 });
  assert.deepEqual([single["BEAR-WHITE"]?.craftCapacity, single["KOL-UNCERT"]?.craftCapacity], [3, 0]);
  const pureSingle = computeSafeLiveStockPlan([weaver], [{ style: styleA, shareWeight: 100, availableReadyStock: 2 }], { nowUtcMs: nowUtc, horizonDays: 3 });
  assert.deepEqual([pureSingle["BEAR-WHITE"]?.craftCapacity, pureSingle["BEAR-WHITE"]?.totalSafeQty], [5, 7]);
  const split = computeSafeLiveStockPlan([weaver], [{ style: styleA, shareWeight: 50, availableReadyStock: 0 }, { style: styleB, shareWeight: 50, availableReadyStock: 1 }], { nowUtcMs: nowUtc, horizonDays: 3, responseRate: 1.0 });
  assert.deepEqual([split["BEAR-WHITE"]?.craftCapacity, split["RABBIT-PINK"]?.craftCapacity, split["RABBIT-PINK"]?.totalSafeQty], [3, 3, 4]);
  const fleet = Array.from({ length: 1000 }, (_, i) => ({ userId: `usr_perf_${i}`, acceptingOrders: i % 10 !== 0, restDays: i % 4 === 0 ? ["2026-11-25"] : [], dailyCapacityMin: 240 + (i % 3) * 60, speedFactor: 0.9 + (i % 4) * 0.1, backlogMin: (i % 5) * 30 }));
  const tStart = performance.now();
  const fleetPlan = computeSafeLiveStockPlan(fleet, [{ style: styleA, shareWeight: 70, availableReadyStock: 12 }, { style: styleB, shareWeight: 30, availableReadyStock: 5 }], { nowUtcMs: nowUtc, horizonDays: 5 });
  const elapsedMs = performance.now() - tStart;
  assert.ok(fleetPlan["BEAR-WHITE"]!.totalSafeQty > 1000 && elapsedMs < 50, `elapsed ${elapsedMs.toFixed(2)}ms`);
});

test("Modular pattern composer merges reusable blocks, custom color overrides, standardMin and BOM cost", () => {
  const base = { authorUserId: "usr_creator", status: "approved" as const, updatedAt: 1000 };
  const bodyMod = { ...base, _id: "mod_sasa_body_v1", name: "通用sasa身体", category: "body" as const, standardMin: 60, yarnBom: [{ yarnCode: "WHITE", netWeightG: 15 }], extraAccessoryCostFen: asFen(100), steps: [{ rowNo: 1, text: "身体环起 6X", stitchCount: 6 }] };
  const beretMod = { ...base, _id: "mod_beret_v1", name: "可换色贝雷帽", category: "outfit" as const, standardMin: 25, yarnBom: [{ yarnCode: "PINK", netWeightG: 8, slotKey: "HAT_MAIN" }], extraAccessoryCostFen: ZERO_FEN, steps: [{ rowNo: 1, text: "帽子环起 8X", stitchCount: 8 }] };
  const composed = composeModularPatternAndBom(
    [{ module: bodyMod }, { module: beretMod, colorSlotOverrides: { HAT_MAIN: "MINT" } }],
    { WHITE: { unitWeightG: 50, unitCostFen: asFen(500) }, PINK: { unitWeightG: 50, unitCostFen: asFen(500) }, MINT: { unitWeightG: 50, unitCostFen: asFen(600) } },
    1000,
  );
  assert.deepEqual([composed.standardMin, composed.assembledParts.length, composed.bomCost.totalMaterialCostFen], [85, 2, 378]);
  assert.deepEqual(composed.mergedYarnBom, [{ yarnCode: "WHITE", netWeightG: 15 }, { yarnCode: "MINT", netWeightG: 8 }]);
});

test("computeDoudianPickupSchedule defers post-16:45 normal orders to next day 08:30 CST and relays urgent orders to JD", () => {
  const midDay = Date.UTC(2026, 11, 7, 6, 20);
  const live = computeDoudianPickupSchedule({ nowUtcMs: midDay });
  assert.deepEqual([live.dispatchEligibleAt, live.isDeferredToTomorrow, live.preferJdUrgentRelay], [midDay, false, false]);
  assert.match(live.expectedPickupText, /今天下午 5 点前/);
  const evening = Date.UTC(2026, 11, 7, 9, 10);
  const normalDeferred = computeDoudianPickupSchedule({ nowUtcMs: evening, promisedShipDeadlineAt: evening + 36 * 3600_000 });
  assert.deepEqual([normalDeferred.isDeferredToTomorrow, normalDeferred.preferJdUrgentRelay, normalDeferred.dispatchEligibleAt], [true, false, Date.UTC(2026, 11, 8, 0, 30)]);
  assert.match(normalDeferred.expectedPickupText, /明天上午/);
  const urgentEvening = computeDoudianPickupSchedule({ nowUtcMs: evening, promisedShipDeadlineAt: evening + 10 * 3600_000, jdCutoffHourCst: 19, jdCutoffMinuteCst: 30 });
  assert.deepEqual([urgentEvening.dispatchEligibleAt, urgentEvening.preferJdUrgentRelay, urgentEvening.isDeferredToTomorrow], [evening, true, false]);
  assert.ok(/京东/.test(urgentEvening.expectedPickupText) && /7 点半前/.test(urgentEvening.expectedPickupText));
  const morningSched = computeDoudianPickupSchedule({ nowUtcMs: Date.UTC(2026, 11, 7, 23, 0) - 24 * 3600_000 });
  assert.equal(morningSched.dispatchEligibleAt, Date.UTC(2026, 11, 7, 0, 30));
  assert.match(morningSched.expectedPickupText, /今天上午 9 点后/);
});

test("shippingSchedule risk classification, urgent region break, and 4-color internal flags work accurately", () => {
  const now = Date.UTC(2026, 11, 7, 6, 0);
  assert.deepEqual([
    isUrgentBreakRegionProtect({ promisedShipDeadlineAt: now + 72 * 3600_000 }, now),
    isUrgentBreakRegionProtect({ promisedShipDeadlineAt: now + 30 * 3600_000 }, now),
    isUrgentBreakRegionProtect({ doudianRiskTags: ["催发货"] }, now),
    classifyDoudianPreDispatchAction({ buyerNote: "帮我换粉色" }),
    classifyDoudianPreDispatchAction({ doudianRiskTags: ["双地址"] }),
    classifyDoudianPreDispatchAction({ doudianRiskTags: ["预约发货"] }),
    classifyDoudianPreDispatchAction({ doudianRiskTags: ["商品卡"] }),
    computeDesiredDoudianFlagColor({ status: "offered" }),
    computeDesiredDoudianFlagColor({ status: "making" }),
    computeDesiredDoudianFlagColor({ status: "making" }, true),
    computeDesiredDoudianFlagColor({ status: "ready_to_ship" }),
    formatTrackingLast4("321510017570620"),
  ], [false, true, true, "hold_for_review", "hold_for_review", "defer_dispatch", "dispatch_now", "none", "yellow", "red", "green", "0620"]);
});

test("Audit Wave 1: aftersale classifier, multi-SKU extraction, Excel corrupted ID, origin allowlist, per-line bills, and per-package double-snapshot", () => {
  for (const [text, expected] of [
    ["待买家退货（6天23小时后超时自动关闭）", "refunding"], ["取消订单退款成功", "refunded"], ["商家已拒绝，待买家修改", "refunding"],
    ["售后关闭", "closed"], ["买家已撤销", "closed"], ["已取消申请", "closed"], ["商家已拒绝", "closed"], ["申请退款，待商家处理", "refunding"],
  ] as const) assert.equal(classifyAftersaleStatusText(text).status, expected);
  assert.deepEqual(extractAllSkuCodesFromOrderRowText("商家编码：TZ-SASA-01 x1 | 商家编码：TZ-MOMO-01 x1"), ["TZ-SASA-01", "TZ-MOMO-01"]);
  assert.deepEqual(["6912345678901230000", "6.91235e18", "6.91235E+18", "6941000000000000101"].map(isCorruptedExcelOrderId), [true, true, true, false]);
  assert.deepEqual([
    isAllowedAdminBridgeTabUrl("https://evil-attacker-12345.tcloudbaseapp.com/pwn.html"),
    isAllowedAdminBridgeTabUrl("https://gengduomi-d2gx44r3jda1fb1c4-1440904924.tcloudbaseapp.com/admin/index.html"),
    isTrustedWorkstationOrigin("https://evil-attacker-12345.tcloudbaseapp.com"),
    isTrustedWorkstationOrigin("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    isTrustedWorkstationOrigin("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", { allowedExtensionIds: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] }),
    isTrustedWorkstationOrigin("http://127.0.0.1:3880"),
    isTrustedCloudbaseHostname("", [""]),
    isTrustedCloudbaseHostname("", ["   "]),
    isTrustedWorkstationOrigin("chrome-extension://", { allowedExtensionIds: [""] }),
  ], [false, true, false, false, true, true, false, false, false]);
  const csvCarriers = parseDouyinCsvText("子订单编号,运单号,物流商\n6912345678901234567,TRK1,Custom-YD\n6912345678901234568,TRK2,Local_SF\n6912345678901234569,TRK3,ZTO\n6912345678901234570,TRK4,中通快递");
  assert.deepEqual(csvCarriers.logisticsRows?.map((r) => [r.trackingNo, r.carrierCode]), [["TRK1", "Custom-YD"], ["TRK2", "Local_SF"], ["TRK3", "ZTO"], ["TRK4", "zhongtong"]]);
  const lines = extractPerLineScrapedBills([{ trackingNo: "YD1", amountFen: 339, feeType: "PRE", billId: "B1" }, { trackingNo: "YD1", amountFen: 80, feeType: "DIFF", billId: "B2" }, { trackingNo: "YD1", amountFen: 339, feeType: "PRE", billId: "B1" }]);
  assert.deepEqual([lines.bills.length, lines.duplicatesSkipped, lines.bills[0]?.billKey, lines.bills[1]?.billKey], [2, 1, "YD1|id:B1", "YD1|id:B2"]);
  const snap = evaluateFourDispatchGates({
    targetOrderIds: ["6941000000000000101", "6941000000000000102"], selectedOrderIds: ["6941000000000000101", "6941000000000000102"],
    weaverNo: "ZJ26108", matchedAddressOptions: ["D1-ZJ26108-李姐"], selectedAddressText: "D1-ZJ26108-李姐",
    selectedCarrierText: "韵达快递", primaryCarrier: "韵达快递", fallbackCarrier: "中通快递",
    estimatedFreightFen: null, perPackageFreightFen: [339, 339], maxFreightFen: 600, blockingAlerts: [],
  });
  assert.deepEqual([snap.allGreen, validateDoubleSnapshotEqual(snap, { ...snap, perPackageFreightFen: [339, 339] }).valid, validateDoubleSnapshotEqual(snap, { ...snap, perPackageFreightFen: [339, 450] }).valid], [true, true, false]);
});
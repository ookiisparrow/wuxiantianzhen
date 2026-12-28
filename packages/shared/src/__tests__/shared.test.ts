import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_COLLECTION_NAMES, AppError, COLLECTIONS, ERROR_CODES, ORDER_PACKAGE_STATUS_SPEC, RECRUIT_FUNNEL_SPEC, YARN_CLAIM_STATUS_SPEC, ZERO_FEN, addAwakeHoursCst, asFen, asPatternModuleId, assertOutboundDoudianOrderId, assertOutboundDoudianOrderIds, calculateBomMaterialCost, canTransition, classifyAftersaleStatusText, classifyDoudianPreDispatchAction, composeModularPatternAndBom, computeDesiredDoudianFlagColor, computeDoudianPickupSchedule, computeSafeLiveStockPlan, computeWeaverFreeMin, detectAlertWebhookProvider, evaluateFourDispatchGates, extractAllSkuCodesFromOrderRowText, formatAlertWebhookRequest, formatCstWeekKey, formatCstYmd, formatTrackingLast4, formatYuan, isCorruptedExcelOrderId, isTrustedCloudbaseHostname, isTrustedWorkstationOrigin, isUrgentBreakRegionProtect, maskAlertWebhookUrl, parseDouyinCsvText, validateDoubleSnapshotEqual } from "../index.ts";
import { AppError as SubpathAppError, ERROR_CODES as SUBPATH_ERROR_CODES, type ErrorCode } from "@wxtz/shared/errors";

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
  const maxElapsedMs = process.env.CI ? 500 : 50;
  assert.ok(fleetPlan["BEAR-WHITE"]!.totalSafeQty > 1000 && elapsedMs < maxElapsedMs, `elapsed ${elapsedMs.toFixed(2)}ms (limit=${maxElapsedMs}ms)`);
});

test("Modular pattern composer merges reusable blocks, custom color overrides, standardMin and BOM cost", () => {
  const base = { authorUserId: "usr_creator", status: "approved" as const, updatedAt: 1000 };
  const bodyMod = { ...base, _id: asPatternModuleId("mod_sasa_body_v1"), name: "通用sasa身体", category: "body" as const, standardMin: 60, yarnBom: [{ yarnCode: "WHITE", netWeightG: 15 }], extraAccessoryCostFen: asFen(100), steps: [{ rowNo: 1, text: "身体环起 6X", stitchCount: 6 }] };
  const beretMod = { ...base, _id: asPatternModuleId("mod_beret_v1"), name: "可换色贝雷帽", category: "outfit" as const, standardMin: 25, yarnBom: [{ yarnCode: "PINK", netWeightG: 8, slotKey: "HAT_MAIN" }], extraAccessoryCostFen: ZERO_FEN, steps: [{ rowNo: 1, text: "帽子环起 8X", stitchCount: 8 }] };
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
    ["售后关闭", "closed"], ["买家已撤销", "closed"], ["已取消申请", "closed"], ["商家已拒绝", "refunding"], ["平台已拒绝", "closed"], ["申请退款，待商家处理", "refunding"],
  ] as const) assert.equal(classifyAftersaleStatusText(text).status, expected);
  assert.deepEqual(extractAllSkuCodesFromOrderRowText("商家编码：TZ-SASA-01 x1 | 商家编码：TZ-MOMO-01 x1"), ["TZ-SASA-01", "TZ-MOMO-01"]);
  assert.deepEqual(["6912345678901230000", "6.91235e18", "6.91235E+18", "6941000000000000101"].map(isCorruptedExcelOrderId), [true, true, true, false]);
  assert.deepEqual([
    isTrustedWorkstationOrigin("https://evil-attacker-12345.tcloudbaseapp.com"),
    isTrustedWorkstationOrigin("https://cloud1-d8g0zdtwsc86f0ed8-1557746601.tcloudbaseapp.com"),
    isTrustedWorkstationOrigin("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    isTrustedWorkstationOrigin("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", { allowedExtensionIds: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] }),
    isTrustedWorkstationOrigin("http://127.0.0.1:3880"),
    isTrustedCloudbaseHostname("", [""]),
    isTrustedCloudbaseHostname("", ["   "]),
    isTrustedWorkstationOrigin("chrome-extension://", { allowedExtensionIds: [""] }),
  ], [false, true, false, true, true, false, false, false]);
  const csvCarriers = parseDouyinCsvText("子订单编号,运单号,物流商\n6912345678901234567,TRK1,Custom-YD\n6912345678901234568,TRK2,Local_SF\n6912345678901234569,TRK3,ZTO\n6912345678901234570,TRK4,中通快递");
  assert.deepEqual(csvCarriers.logisticsRows?.map((r) => [r.trackingNo, r.carrierCode]), [["TRK1", "Custom-YD"], ["TRK2", "Local_SF"], ["TRK3", "zhongtong"], ["TRK4", "zhongtong"]]);
  const snap = evaluateFourDispatchGates({
    targetOrderIds: ["6941000000000000101", "6941000000000000102"], selectedOrderIds: ["6941000000000000101", "6941000000000000102"],
    weaverNo: "ZJ26108", matchedAddressOptions: ["D1-ZJ26108-李姐"], selectedAddressText: "D1-ZJ26108-李姐",
    selectedCarrierText: "韵达快递", primaryCarrier: "韵达快递", fallbackCarrier: "中通快递",
    estimatedFreightFen: null, perPackageFreightFen: [339, 339], maxFreightFen: 600, blockingAlerts: [],
  });
  assert.deepEqual([snap.allGreen, validateDoubleSnapshotEqual(snap, { ...snap, perPackageFreightFen: [339, 339] }).valid, validateDoubleSnapshotEqual(snap, { ...snap, perPackageFreightFen: [339, 450] }).valid], [true, true, false]);
});

test("alertWebhook detects providers, formats payloads, redacts PII/JWT, masks secrets, and enforces HTTPS/localhost", () => {
  const feishuUrl = "https://open.feishu.cn/open-apis/bot/v2/hook/secret-feishu-hook-998877";
  const larkUrl = "https://open.larksuite.com/open-apis/bot/v2/hook/secret-lark-hook-112233";
  const wecomUrl = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=secret-wecom-key-693a";
  const dingUrl = "https://oapi.dingtalk.com/robot/send?access_token=secret-ding-tok-4455&sign=secret-sign-6677";
  const barkOfficialUrl = "https://api.day.app/SecretBarkDeviceKey998877";
  const barkSelfHostedUrl = "https://push.example.com/bark/SecretSelfHostedBarkKey";
  const customUrl = "https://hooks.example.com/v1/alerts/secret-custom-token-0011";
  const localUrl = "http://127.0.0.1:8787/hook/local-secret-123";

  assert.deepEqual([
    detectAlertWebhookProvider(feishuUrl),
    detectAlertWebhookProvider(larkUrl),
    detectAlertWebhookProvider(wecomUrl),
    detectAlertWebhookProvider(dingUrl),
    detectAlertWebhookProvider(barkOfficialUrl),
    detectAlertWebhookProvider(barkSelfHostedUrl),
    detectAlertWebhookProvider(customUrl),
    detectAlertWebhookProvider("not-a-url"),
  ], ["feishu", "feishu", "wecom", "dingtalk", "bark", "bark", "custom", "custom"]);

  const masked = [
    maskAlertWebhookUrl(wecomUrl),
    maskAlertWebhookUrl(feishuUrl),
    maskAlertWebhookUrl(dingUrl),
    maskAlertWebhookUrl(barkOfficialUrl),
    maskAlertWebhookUrl(barkSelfHostedUrl),
    maskAlertWebhookUrl("https://user:superpass@hooks.example.com/v1/hook/tok999#frag"),
    maskAlertWebhookUrl(""),
    maskAlertWebhookUrl("invalid-url"),
    maskAlertWebhookUrl("https://bark.myhost.com/AbCdEf123456/push"),
    maskAlertWebhookUrl("https://bark.myhost.com/MySecretBarkKey"),
    maskAlertWebhookUrl("https://hooks.example.com/my_secret_token"),
    maskAlertWebhookUrl("https://hooks.example.com/send?mySecret&x=mySecret=1"),
    maskAlertWebhookUrl(localUrl),
  ];
  assert.equal(masked[0], "https://qyapi.weixin.qq.com/cgi-bin/...?key=***");
  assert.equal(masked[1], "https://open.feishu.cn/open-apis/...***");
  assert.equal(masked[2], "https://oapi.dingtalk.com/robot/...?access_token=***&sign=***");
  assert.equal(masked[3], "https://api.day.app/***");
  assert.equal(masked[4], "https://push.example.com/bark/...***");
  assert.equal(masked[6], "");
  assert.equal(masked[7], "");
  assert.equal(masked[8], "https://bark.myhost.com/...***");
  assert.equal(masked[9], "https://bark.myhost.com/***");
  assert.equal(masked[10], "https://hooks.example.com/***");
  assert.equal(masked[11], "https://hooks.example.com/send?***&x=***");
  assert.equal(masked[12], "http://127.0.0.1:8787/hook/...***");
  for (const secret of [
    "secret-wecom-key-693a",
    "secret-feishu-hook-998877",
    "secret-ding-tok-4455",
    "secret-sign-6677",
    "SecretBarkDeviceKey998877",
    "SecretSelfHostedBarkKey",
    "superpass",
    "tok999",
    "frag",
    "AbCdEf123456",
    "MySecretBarkKey",
    "my_secret_token",
    "mySecret",
    "local-secret-123",
  ]) {
    assert.ok(masked.every((m) => !m.includes(secret)), `masked URL leaked secret: ${secret}`);
  }

  const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfMSJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
  const sensitiveInput = {
    kind: "dispatch_blocked",
    severity: "critical" as const,
    title: `联系 13812345678 处理 ${"超长标题".repeat(40)}`,
    message: `令牌 ${fakeJwt}，寄往浙江省杭州市西湖区文三路99号，手机13900001111 ${"详情".repeat(450)}`,
    ts: 1700000000000,
    shopId: "shop_01",
  };

  const feishuReq = formatAlertWebhookRequest(`  ${feishuUrl}  `, sensitiveInput);
  assert.equal(feishuReq.provider, "feishu");
  assert.equal(feishuReq.url, feishuUrl);
  assert.equal(feishuReq.method, "POST");
  assert.equal(feishuReq.headers["Content-Type"], "application/json; charset=utf-8");
  assert.ok(feishuReq.redactedTitle.length <= 120 && feishuReq.redactedMessage.length <= 800);
  assert.ok(feishuReq.redactedTitle.includes("138****5678") && !feishuReq.redactedTitle.includes("13812345678"));
  assert.ok(feishuReq.redactedMessage.includes("[REDACTED_JWT]") && !feishuReq.redactedMessage.includes(fakeJwt));
  assert.ok(feishuReq.redactedMessage.includes("[REDACTED_ADDR]") && !feishuReq.redactedMessage.includes("文三路99号"));
  assert.ok(feishuReq.redactedMessage.includes("139****1111") && !feishuReq.redactedMessage.includes("13900001111"));
  assert.deepEqual(feishuReq.body, {
    msg_type: "text",
    content: { text: `[紧急] ${feishuReq.redactedTitle}\n${feishuReq.redactedMessage}` },
  });

  const wecomReq = formatAlertWebhookRequest(wecomUrl, { kind: "freight_warn", severity: "warn", title: "运费偏高", message: "需复核" });
  assert.deepEqual(wecomReq.body, { msgtype: "text", text: { content: "[提醒] 运费偏高\n需复核" } });

  const dingReq = formatAlertWebhookRequest(dingUrl, { kind: "daily_summary", severity: "info", title: "日终汇总", message: "已完成 12 单" });
  assert.deepEqual(dingReq.body, { msgtype: "text", text: { content: "[日报] 日终汇总\n已完成 12 单" } });

  const barkCrit = formatAlertWebhookRequest(barkOfficialUrl, { kind: "captcha", severity: "critical", title: "出现滑块", message: "请处理" });
  assert.deepEqual(barkCrit.body, { title: "[紧急] 出现滑块", body: "请处理", group: "wxtz-workstation", level: "timeSensitive" });
  const barkInfo = formatAlertWebhookRequest(barkSelfHostedUrl, { kind: "daily", severity: "info", title: "日报", message: "一切正常" });
  assert.deepEqual(barkInfo.body, { title: "[日报] 日报", body: "一切正常", group: "wxtz-workstation", level: "active" });

  const customReq = formatAlertWebhookRequest(customUrl, { kind: "refund_blocked", severity: "critical", title: "退单拦截", message: "已拦截", ts: 1700000000000, shopId: "shop_a" });
  assert.deepEqual(customReq.body, {
    event: "refund_blocked",
    severity: "critical",
    title: "退单拦截",
    message: "已拦截",
    ts: 1700000000000,
    shopId: "shop_a",
    msgtype: "text",
    text: { content: "[紧急] 退单拦截\n已拦截" },
    content: { text: "[紧急] 退单拦截\n已拦截" },
  });
  const localReq = formatAlertWebhookRequest(localUrl, { kind: "ping", severity: "info", title: "测试", message: "ok", ts: 123 });
  assert.equal("shopId" in localReq.body, false);

  for (const badUrl of ["", "http://evil.example.com/hook", "http://10.0.0.5:8080/hook", "javascript:alert(1)", "ftp://example.com/hook"]) {
    assert.throws(() => formatAlertWebhookRequest(badUrl, { kind: "test", severity: "info", title: "t", message: "m" }));
  }
});

test("assertOutboundDoudianOrderId and assertOutboundDoudianOrderIds accept valid outbound IDs and reject empty or synthetic IDs", () => {
  assert.equal(assertOutboundDoudianOrderId(" 6951234567890 "), "6951234567890");
  assert.deepEqual(assertOutboundDoudianOrderIds([]), []);
  assert.deepEqual(assertOutboundDoudianOrderIds(["6951234567890", " 6951234567899 "]), ["6951234567890", "6951234567899"]);
  for (const badId of ["", "   ", "6951234567890_1", " 6951234567890_2 "]) {
    assert.throws(() => assertOutboundDoudianOrderId(badId), /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/);
  }
  assert.throws(() => assertOutboundDoudianOrderIds(["6951234567890", "6951234567890_2"]), /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/);
  assert.throws(() => assertOutboundDoudianOrderIds([""]), /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/);
});

test("PR-03 shared subpath exports stay in 1:1 parity with tsconfig.base.json, preserve root exports, and fail closed on undeclared subpaths", async () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
  const sharedPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "packages/shared/package.json"), "utf8")) as {
    exports: Record<string, string>;
  };
  const tsconfigBase = JSON.parse(fs.readFileSync(path.join(rootDir, "tsconfig.base.json"), "utf8")) as {
    compilerOptions: { paths: Record<string, string[]> };
  };

  const expectedPaths: Record<string, string[]> = {};
  for (const [expKey, targetRel] of Object.entries(sharedPkg.exports)) {
    assert.equal(expKey === "." || expKey.startsWith("./"), true, `invalid export key: ${expKey}`);
    assert.equal(expKey.includes("*"), false, `wildcard subpath export is forbidden: ${expKey}`);
    assert.equal(
      targetRel.startsWith("./src/") && targetRel.endsWith(".ts") && !targetRel.endsWith(".d.ts"),
      true,
      `export target must be a runtime .ts file under ./src/: ${targetRel}`,
    );
    const spec = expKey === "." ? "@wxtz/shared" : `@wxtz/shared/${expKey.slice(2)}`;
    const expectedTsPath = `./packages/shared/${targetRel.slice(2)}`;
    assert.equal(fs.existsSync(path.join(rootDir, "packages/shared", targetRel)), true, `missing export target ${targetRel}`);
    expectedPaths[spec] = [expectedTsPath];
  }
  const actualSharedPaths = Object.fromEntries(
    Object.entries(tsconfigBase.compilerOptions.paths).filter(([k]) => k === "@wxtz/shared" || k.startsWith("@wxtz/shared/")),
  );
  assert.deepEqual(actualSharedPaths, expectedPaths);

  const code: ErrorCode = SUBPATH_ERROR_CODES.VALIDATION_ERROR;
  const err = new SubpathAppError(code, "bad input", { field: "skuCode" });
  assert.equal(err instanceof AppError, true);
  assert.strictEqual(SubpathAppError, AppError);
  assert.strictEqual(SUBPATH_ERROR_CODES, ERROR_CODES);
  assert.equal(err.code, "VALIDATION_ERROR");

  const dynErrors = await import("@wxtz/shared/errors");
  assert.strictEqual(dynErrors.AppError, AppError);
  assert.strictEqual(dynErrors.ERROR_CODES, ERROR_CODES);

  const dynPorts = await import("@wxtz/shared/worktreePorts");
  assert.deepEqual(dynPorts.deriveWorktreePorts("/tmp/main", false), { slot: 0, ...dynPorts.MAIN_WORKTREE_PORTS });

  const undeclaredSpec = ["@wxtz", "shared", "collections"].join("/");
  await assert.rejects(() => import(undeclaredSpec), (e: unknown) => {
    const rec = e as { code?: string };
    return rec?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED";
  });
});
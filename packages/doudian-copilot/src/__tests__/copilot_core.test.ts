import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  aggregateScrapedBills, classifyAftersaleStatusText, classifyPageUrl, computeStateDiffOrderSets,
  deduplicateScrapedLogistics, detectOrderRowRiskFlags, diffStockWaterlines, evaluateAddressDeleteLocks,
  evaluateAftersaleGuard, evaluateFourDispatchGates, evaluateShopSafetySwitches, extractActiveParcelAnomalies,
  extractAftersaleOrderIdsFromRowText, extractCarrierCutoffFromCardText, extractCourierMetaFromShippedRowText,
  extractDoudianOrderTags, extractMaskedBuyerNameFromOrderRowText, extractOrderIdsFromText,
  extractSkuCodeFromOrderRowText, extractWeaverShortCode, formatCstHm, getCstDateKey,
  isCancelledShippedWaybillText, matchesWeaverAddressOption, normalizeCarrierCode, normalizeProvinceName,
  parseCstDateTimeMs, parsePromisedShipDeadlineMs, parseYuanTextToFen, selectBestAllowedCarrierFromCards,
  validateNewAddressForm,
} from "../core/extractors.ts";
import { DEFAULT_COPILOT_SETTINGS, DOUDIAN_PAGE_URLS } from "../core/types.ts";
import {
  computeHumanPaceDelayMs, decideDispatchRecovery, decodeJwtExpMs, encodePairingCode, formatEndpointShortLabel,
  formatNextScheduleLabel, isAllowedAdminBridgeTabUrl, isAllowedExternalEndpointUrl, isLocalhostEndpointUrl,
  isTokenExpiringSoon, parsePairingCode, redactSensitiveText, shouldContinuePagination, shouldTripCircuitBreaker,
  stripInternalErrorPrefix, validateDoubleSnapshotEqual, verifyPageCompletenessForZeroRefund,
} from "../core/autonomy.ts";
import {
  ALARM_DAILY_CLOCK, ALARM_ORDER_SYNC, AUTOPILOT_STATE_KEY, CONFIRM_WAIT_LEASE_TTL_MS, SETTINGS_KEY,
  canResumeFromResolvedException, decideScheduledDailyTask, ensureDoudianOpenOnSidepanelOpen, ensureDoudianPage,
  ensureHydrated, getLiveState, handleAlarmEvent, invokeWxtzApi, isPendingConfirmExpired, loadDailyProgress,
  loadSettings, pauseAutopilot, persistAutopilotState, releaseWorkflowLock, resetStateStoreMemoryForTest,
  resolveExceptionState, saveDailyProgress, saveSettings, sendTabCommandToId, shouldBlockAlarmForPhase,
  syncAlarms, tryAcquireWorkflowLockSync, tryAutoConnectOrRefreshSession, tryAutoRecoverPausedState, upsertException,
} from "../background/runtime.ts";
import { filterAndQuarantineDispatchGroups, handleConfirmPendingDispatch, runDispatchWave } from "../background/workflows/dispatchWave.ts";
import { refreshLiveRefundsAndFlagMakingAlerts, runAutoAudit, runAutoOrderSync } from "../background/workflows/syncAndReconcile.ts";
import { buildContentPageFingerprint, getVisibleBlockingModals } from "../content/domPrimitives.ts";
import { mapDouyinRefundRows } from "../../../admin/src/douyinCsvParse.js";
import { createCloudMainHandler, dispatchCloudAction } from "@wxtz/cloud";
import { COLLECTIONS, asFen } from "@wxtz/shared";
import {
  FakeElement, PKG_DIR, installMockChromeEnv, jsonResp, mkAddrRow, mkAuthedStorage, mkCloudFixture,
  mkComplete, mkDispatchGroup, mkEmptySnapshot, mkGateInput, mkOrderPkg, mkPrepareRes, mkWeaverDoc,
  readAllTsFilesRecursive, withCloudMap, withFakeDom, withMockFetch,
} from "./_helpers.ts";

test("1. URL classifier, concatenated 19-digit orderId extractor & 7-char province short-code parser", () => {
  for (const [u, exp] of [
    ["https://fxg.jinritemai.com/ffa/morder/logistics/online-post", "online_post"], ["https://fxg.jinritemai.com/ffa/logistics/parcelCenter", "parcel_center"],
    ["https://fxg.jinritemai.com/ffa/morder/order/list", "order_list"], ["https://fxg.jinritemai.com/ffa/merchant-aftersale-workbench/aftersale/list", "aftersale_list"],
    ["https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping", "shipping_bill"], ["https://fxg.jinritemai.com/ffa/morder/logistics/address-list", "address_list"],
    ["https://fxg.jinritemai.com/ffa/logistics-service/online-express/price-inquiry", "price_inquiry"], ["https://fxg.jinritemai.com/ffa/g/list", "goods_list"],
    ["https://im.jinritemai.com/pc_seller_v2/main/workspace", "unsupported"], ["https://mybank.icbc.com.cn/icbc/perbank/index.jsp", "unsupported"],
  ] as const) assert.equal(classifyPageUrl(u), exp);
  assert.deepEqual(extractOrderIdsFromText("订单号6941234567890123456周* | 另一单6941234567890123457沈** | 运单770359917742954"), ["6941234567890123456", "6941234567890123457"]);
  assert.deepEqual([extractWeaverShortCode("D1-ZJ26108-林织巧"), extractWeaverShortCode("D1-WV-JZH-001-林织巧"), parseYuanTextToFen("¥3.14"), parseYuanTextToFen("-0.50元"), parseCstDateTimeMs("2026-12-06 16:30:00")], ["ZJ26108", "WV-JZH-001", 314, -50, Date.parse("2026-12-06T16:30:00+08:00")]);
});

test("2. P0-1 Five-Gate Hard Assertion Engine blocks every single mismatch and turns allGreen only when all 5 pass", () => {
  const green = evaluateFourDispatchGates(mkGateInput({ targetOrderIds: ["6941000000000000001", "6941000000000000002"], selectedOrderIds: ["6941000000000000002", "6941000000000000001"], matchedAddressOptions: ["D1-ZJ26108-林织巧 138****1111 浙江省杭州市西湖区"], selectedAddressText: "D1-ZJ26108-林织巧 138****1111 浙江省杭州市西湖区", estimatedFreightFen: 283 }));
  assert.deepEqual([green.allGreen, green.gates.every((g) => g.passed)], [true, true]);
  const dup = evaluateFourDispatchGates(mkGateInput({ matchedAddressOptions: ["D1-ZJ26108-林织巧", "D1-ZJ26108-林织巧(旧)"], estimatedFreightFen: 310 }));
  assert.deepEqual([dup.allGreen, dup.gates[1]!.passed], [false, false]);
  const bad = evaluateFourDispatchGates(mkGateInput({ selectedOrderIds: ["6941000000000000001", "6941000000000000099"], selectedCarrierText: "顺丰速运", estimatedFreightFen: 1200, blockingAlerts: ["检测到滑块安全验证"] }));
  assert.deepEqual([bad.allGreen, bad.gates[0]!.passed, bad.gates[2]!.passed, bad.gates[3]!.passed], [false, false, false, false]);
});

test("3. P0-2 / P0-3 / P1-4 deduplicateScrapedLogistics & aggregateScrapedBills enforce strict 揽件时间 and dual-row bill sum", () => {
  const d = deduplicateScrapedLogistics([
    { trackingNo: "JT2221925614293", externalOrderIds: ["6941000000000000001"], carrierLabel: "极兔速递", statusText: "已发货" },
    { trackingNo: "770359917742954", externalOrderIds: ["6941000000000000002"], carrierLabel: "申通快递", pickedUpAtText: "2026-12-06 16:30:00", anomalyTypes: ["即将发运超时"] },
    { trackingNo: "770359917742954", externalOrderIds: ["6941000000000000002"], carrierLabel: "申通快递", pickedUpAtText: "2026-12-06 16:30:00", anomalyTypes: ["揽收超时"] },
  ]);
  assert.deepEqual([d.mergedDuplicatesCount, d.rows.length, d.rows[0]!.pickedUpAtMs, d.rows[1]!.anomalyTypes, d.rows[1]!.pickedUpAtMs! > 0], [1, 2, undefined, ["即将发运超时", "揽收超时"], true]);
  const b = aggregateScrapedBills([{ trackingNo: "JT2221925614293", amountFen: 180, feeType: "配送费（预扣）" }, { trackingNo: "JT2221925614293", amountFen: 100, feeType: "配送费" }]);
  assert.deepEqual([b.errors, b.bills], [[], [{ trackingNo: "JT2221925614293", totalCostFen: 280, lineCount: 2 }]]);
});

test("4. P1-2 / P1-3 / P1-5 pure guards: after-sale red alert, 4-switch audit, 3-lock delete guard", () => {
  const g = evaluateAftersaleGuard({ found: true, externalOrderId: "6941000000000000001", packageId: "pkg_001", packageStatus: "making", weaverNo: "ZJ26108", startedMakingAt: Date.parse("2026-12-06T09:00:00+08:00"), isMakingOrPast: true, skuSummary: "天真宝宝·sasa 挂件 ×1", bagQrCode: "BAG-081" });
  assert.equal(g.severity, "danger"); assert.match(g.headline, /已开工/);
  const a = evaluateShopSafetySwitches({ autoMergeVisible: true, autoMergeEnabled: true, shipOriginText: "单一发货地", autoShipVisible: true, autoShipEnabled: false, defaultReturnAddressText: "默认退货地址 D1-ZJ26108-林织巧" });
  assert.deepEqual([a.hasViolation, a.items.filter((i) => i.status === "violation").length], [true, 4]);
  assert.equal(diffStockWaterlines({ "TZ-SASA-01": { readyStock: 2, craftCapacity: 8, totalSafeQty: 10 } }, [{ skuCode: "TZ-SASA-01", title: "sasa 挂件", shelfStock: 25 }])[0]!.oversellRisk, true);
  const badAddr = validateNewAddressForm({ alias: "D1-ZJ26108-林织巧", contactPhone: "13800001111", province: "浙江省", city: "杭州市", district: "西湖区", detail: "西湖", aftersaleRemark: "ZJ26108 织女" });
  assert.deepEqual([badAddr.valid, badAddr.errors.some((e) => e.includes("售后备注"))], [false, true]);
  const defRow = mkAddrRow({ rowKey: "121515387", first5ColsText: "D1-ZJ26108-林织巧 | 默认发货地址 | 默认退货地址 | 浙江省杭州市", fullRowText: "D1-ZJ26108-林织巧 默认退货地址 删除", weaverNo: "ZJ26108", isDefaultAddress: true, isRemoteNoRecord: false });
  const remRow = mkAddrRow();
  const blk = evaluateAddressDeleteLocks({ targetWeaverNo: "ZJ26108", inFlightPackageCount: 0, rows: [defRow, remRow] });
  assert.deepEqual([blk.safeToDelete, blk.locks[1]!.passed, blk.remoteNoRecordRows.length], [false, false, 1]);
  const safe = evaluateAddressDeleteLocks({ targetWeaverNo: "HB26109", inFlightPackageCount: 0, rows: [remRow] });
  assert.deepEqual([safe.safeToDelete, safe.targetRowKey], [true, "123993545"]);
});

test("5. Build artifact, manifest security boundaries & recursive content/background security source scan", async () => {
  const iconMtime = fs.statSync(path.join(PKG_DIR, "icons/icon16.png")).mtimeMs;
  const buildRes = (await import("../../../../scripts/build-copilot.mjs")).buildCopilotExtension();
  assert.deepEqual([buildRes.ok, buildRes.manifestVersion, buildRes.jsFilesChecked >= 8, fs.statSync(path.join(PKG_DIR, "icons/icon16.png")).mtimeMs], [true, 3, true, iconMtime]);
  const manifest = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.content_scripts.find((c: any) => c.js.includes("content.js"))?.matches, ["https://fxg.jinritemai.com/*"]);
  assert.deepEqual(manifest.content_scripts.find((c: any) => c.js.includes("adminBridge.js"))?.matches, ["https://gengduomi-d2gx44r3jda1fb1c4.tcloudbaseapp.com/*", "https://gengduomi-d2gx44r3jda1fb1c4-1440904924.tcloudbaseapp.com/*", "http://127.0.0.1/*", "http://localhost/*"]);
  assert.ok(!JSON.stringify(manifest).includes("https://*.tcloudbaseapp.com/*") && manifest.content_scripts.length === 2 && manifest.permissions.includes("alarms") && manifest.permissions.includes("notifications"));
  assert.doesNotMatch(JSON.stringify(manifest), /im\.jinritemai\.com|icbc|cmbchina|alipay|bank|955\d\d/i);
  const contentFiles = readAllTsFilesRecursive(path.join(PKG_DIR, "src/content")), bgFiles = readAllTsFilesRecursive(path.join(PKG_DIR, "src/background"));
  assert.ok(contentFiles.length >= 1 && bgFiles.length >= 1);
  for (const f of [...contentFiles, ...bgFiles]) assert.doesNotMatch(f.content, /确定删除|同意退款|获取验证码/);
  assert.match(contentFiles.map((f) => f.content).join("\n"), /async function handleVerifyAndSubmitDispatch[\s\S]*validateDoubleSnapshotEqual\(snap1,\s*snap2\)/);
  const swSrc = fs.readFileSync(path.join(PKG_DIR, "src/background/serviceWorker.ts"), "utf8");
  assert.match(swSrc, /if\s*\(sender\.id\s*!==\s*chrome\.runtime\.id\)\s*return\s+false/);
  assert.match(swSrc, /message\.type\s*!==\s*"BG_ADMIN_BRIDGE_PAIR"\s*\|\|\s*!isAllowedAdminBridgeTabUrl\(sender\.tab\.url,\s*\{\s*configuredEndpointUrl:\s*currentSettings\.endpointUrl\s*\}\)/);
});

test("6. Cloud router alignment: admin.reportDoudianAnomalies idempotency & chrome-extension CORS preflight", async () => {
  const { db, ports, secret, now, ctx } = mkCloudFixture("2026-12-06T12:00:00+08:00");
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkOrderPkg(now, { _id: "pkg_anom_01", orderIds: ["ord_anom_01"], externalOrderIds: ["6941000000000000088"], totalMin: 90, assignedWeaverId: "usr_w_01", itemsSnapshot: [{ skuCode: "TZ-SASA-01", qty: 1, standardMin: 90, yarnBomSnapshot: [], materialCostFen: asFen(200), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(400), weaverShipShareFen: asFen(300), saleType: "made_to_order" }] }));
  await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: "douyin_online:6941000000000000088", orderId: "ord_anom_01", packageId: "pkg_anom_01", createdAt: now });
  const r1 = await dispatchCloudAction(ctx, "admin.reportDoudianAnomalies", { items: [{ externalOrderId: "6941000000000000088", trackingNo: "JT888000111222", carrierCode: "jtexpress", anomalyTypes: ["即将揽收超时", "揽收超时"], anomalyDesc: "网点滞留" }] });
  const r2 = await dispatchCloudAction(ctx, "admin.reportDoudianAnomalies", { items: [{ externalOrderId: "6941000000000000088", trackingNo: "JT888000111222", carrierCode: "jtexpress", anomalyTypes: ["揽收超时"] }] });
  assert.deepEqual([r1.ok, (r1 as any).data.ticketsCreated, r2.ok, (r2 as any).data.ticketsCreated, (r2 as any).data.ticketsSkippedExisting], [true, 1, true, 0, 1]);

  const handler = createCloudMainHandler({ wxCloud: { DYNAMIC_CURRENT_ENV: "test-env", init() {}, database: () => ({ collection() { throw new Error("unused"); }, startTransaction: async () => { throw new Error("unused"); }, command: { in: (v: unknown) => v, gte: (v: unknown) => v, lte: (v: unknown) => v, gt: (v: unknown) => v, lt: (v: unknown) => v } } as any), getWXContext: () => ({}) }, ports, adminJwtSecret: secret });
  const optRes = await handler({ httpMethod: "OPTIONS", path: "/wxtz-api", headers: { Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" } });
  assert.deepEqual([optRes.statusCode, optRes.headers["Access-Control-Allow-Origin"]], [204, undefined]);

  await db.insert(COLLECTIONS.USERS, mkWeaverDoc(now, { _id: "usr_w_todo_01", phone: "13800009999", weaverNo: "ZJ26108", realName: "林织巧", doudianAddrSyncState: "pending_sync", doudianAddressAlias: "D1-ZJ26108-林织巧" }));
  await db.insert(COLLECTIONS.ADDRESSES, { _id: "addr_todo_01", ownerUserId: "usr_w_todo_01", type: "weaver_send", contactName: "林织巧", contactPhone: "13800009999", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路 88 号 2 栋 301", isDefault: true, createdAt: now, updatedAt: now });
  const qRes = await dispatchCloudAction(ctx, "admin.listDoudianDispatchQueue", { doudianShopId: "D1" });
  const todo = (qRes as any).data.addressTodos.find((t: any) => t.weaverNo === "ZJ26108");
  assert.deepEqual([qRes.ok, todo?.address?.contactPhone, todo?.address?.detail], [true, "13800009999", "文三路 88 号 2 栋 301"]);
});

test("7. Strict fxg URL allowlist, CST formatters & plain-Chinese zero-jargon sidepanel HTML", () => {
  for (const [kind, url] of Object.entries(DOUDIAN_PAGE_URLS)) { assert.ok(url.startsWith("https://fxg.jinritemai.com/")); assert.equal(classifyPageUrl(url), kind); }
  const ts = Date.parse("2026-12-06T16:30:00Z");
  assert.deepEqual([getCstDateKey(ts), formatCstHm(ts)], ["2026-12-07", "00:30"]);
  assert.doesNotMatch(fs.readFileSync(path.join(PKG_DIR, "src/sidepanel/sidepanel.html"), "utf8"), /Dry-Run|P0-1|P0-2|P0-3|P1-1|P1-2|DOM 直读|JWT/);
});

test("8. v0.3 Autopilot engine: Gate 5 no-refunded-orders lock, double-snapshot, fail-closed completeness, redaction & L0-L3 recovery", () => {
  const blockedKnown = evaluateFourDispatchGates(mkGateInput({ targetOrderIds: ["6941000000000000001", "6941000000000000002"], selectedOrderIds: ["6941000000000000001", "6941000000000000002"], matchedAddressOptions: ["D1-ZJ26108-林织巧 138****1111 浙江省杭州市西湖区"], selectedAddressText: "D1-ZJ26108-林织巧 138****1111 浙江省杭州市西湖区", knownRefundedOrderIds: ["6941000000000000002"] }));
  assert.deepEqual([blockedKnown.allGreen, blockedKnown.gates[4]!.id, blockedKnown.gates[4]!.passed, blockedKnown.refundedOrderIds], [false, "no_refunded_orders", false, ["6941000000000000002"]]);
  const blockedRow = evaluateFourDispatchGates(mkGateInput({ rowRefundedOrderIds: ["6941000000000000001"] }));
  assert.deepEqual([blockedRow.allGreen, blockedRow.gates[4]!.passed], [false, false]);

  const g1 = evaluateFourDispatchGates(mkGateInput());
  assert.deepEqual([validateDoubleSnapshotEqual(g1, { ...g1 }).valid, validateDoubleSnapshotEqual(g1, { ...g1, estimatedFreightFen: 350 }).valid, validateDoubleSnapshotEqual(g1, blockedKnown).valid], [true, false, false]);
  assert.equal(verifyPageCompletenessForZeroRefund(0, { tableHeaderPresent: false, explicitEmptyStateVisible: false, hasNextPageButton: false, blockingAlerts: [] }).canCommit, false);
  assert.equal(verifyPageCompletenessForZeroRefund(0, { tableHeaderPresent: false, explicitEmptyStateVisible: true, hasNextPageButton: false, blockingAlerts: [] }).confirmZeroRefundsToday, true);
  assert.equal(verifyPageCompletenessForZeroRefund(2, { tableHeaderPresent: true, explicitEmptyStateVisible: false, hasNextPageButton: false, blockingAlerts: ["滑块安全验证"] }).canCommit, false);

  const clean = redactSensitiveText("联系 13812345678 令牌 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_abc123");
  assert.doesNotMatch(clean, /13812345678|eyJhbGci/); assert.match(clean, /138\*\*\*\*5678/); assert.match(clean, /\[REDACTED_JWT\]/);

  const base = { weaverAlias: "D1-ZJ26108-林织巧", primaryCarrier: "中通快递", fallbackCarrier: "韵达快递", maxFreightFen: 600, l1MinConfidence: 0.95 };
  const dRef = decideDispatchRecovery({ ...base, report: blockedKnown });
  assert.equal(dRef.route, "escalate_l3"); if (dRef.route === "escalate_l3") assert.deepEqual([dRef.kind, dRef.pauseWave], ["refund_blocked", false]);
  const dCap = decideDispatchRecovery({ ...base, report: { ...g1, allGreen: false, blockingAlerts: ["检测到滑块安全验证"] }, modelProposal: { action: "close_benign_popup", buttonText: "关闭", confidence: 0.99, reason: "try" } });
  assert.equal(dCap.route, "escalate_l3"); if (dCap.route === "escalate_l3") assert.deepEqual([dCap.kind, dCap.pauseWave], ["captcha", true]);
  const overF = evaluateFourDispatchGates(mkGateInput({ estimatedFreightFen: 750 }));
  assert.deepEqual(decideDispatchRecovery({ ...base, report: overF, modelProposal: { action: "switch_carrier", carrierName: "韵达快递", confidence: 0.97, reason: "乡镇更便宜" } }), { route: "retry_after_l0_action", action: "switch_carrier", value: "韵达快递" });
  const dRej = decideDispatchRecovery({ ...base, report: overF, modelProposal: { action: "switch_carrier", carrierName: "顺丰速运", confidence: 0.99, reason: "unapproved" } });
  assert.equal(dRej.route, "escalate_l3"); if (dRej.route === "escalate_l3") assert.deepEqual([dRej.kind, dRej.suggestedFreightFen], ["freight_over_limit", 750]);
  assert.deepEqual([computeHumanPaceDelayMs(4000, 9000, () => 0), computeHumanPaceDelayMs(4000, 9000, () => 1), computeHumanPaceDelayMs(4000, 9000, () => 0.5), shouldTripCircuitBreaker(1, 2), shouldTripCircuitBreaker(2, 2)], [4000, 9000, 6500, false, true]);
});

test("9. v0.3.2 Auto pending-ship filter & bounded pagination: fail-closed truncation, lookback cutoff & loop termination", () => {
  const base = { pageIndex: 2, maxPages: 15, hasNextButton: true, blockingAlerts: [] as string[], nextPageChanged: true };
  assert.deepEqual(shouldContinuePagination({ ...base, pageIndex: 1 }), { continueLoop: true, truncatedByMaxPages: false, stopReason: "continue" });
  assert.deepEqual(shouldContinuePagination({ ...base, pageIndex: 3, hasNextButton: false }), { continueLoop: false, truncatedByMaxPages: false, stopReason: "no_next_page" });
  assert.deepEqual(shouldContinuePagination({ ...base, reachedLookbackCutoff: true }), { continueLoop: false, truncatedByMaxPages: false, stopReason: "lookback_cutoff" });
  assert.equal(shouldContinuePagination({ ...base, blockingAlerts: ["检测到滑块安全验证"] }).stopReason, "blocking_alert");
  assert.deepEqual(shouldContinuePagination({ ...base, nextPageChanged: false }), { continueLoop: false, truncatedByMaxPages: true, stopReason: "page_unchanged" });
  assert.deepEqual(shouldContinuePagination({ ...base, pageIndex: 15 }), { continueLoop: false, truncatedByMaxPages: true, stopReason: "max_pages_reached" });
  const trunc = verifyPageCompletenessForZeroRefund(150, mkComplete({ explicitEmptyStateVisible: false, hasNextPageButton: true, pagesScraped: 15, truncatedByMaxPages: true }));
  assert.equal(trunc.canCommit, false); assert.match(trunc.blockReason ?? "", /翻页上限/); assert.match(DOUDIAN_PAGE_URLS.order_list, /\?tab=stock_up$/);
  const src = readAllTsFilesRecursive(path.join(PKG_DIR, "src/content")).map((f) => f.content).join("\n");
  for (const re of [/async function switchOrderListFilterTab/, /stock_up/, /child\)\?\(\\d\{18,22\}\)/, /measure-row/, /async function collectAcrossPages/]) assert.match(src, re);
});

test("11. Real Doudian DOM parsing (bracket SKU fallback, compact buyer name, CloudBase host_permissions & two-step drawer)", () => {
  for (const [raw, exp] of [["【钩织花】【004号】商家编码：TZ-SASA-01 默认x1", "TZ-SASA-01"], ["【钩织花】【TZ-PAPA-02】默认x1", "TZ-PAPA-02"], ["【钩织花】【004号】默认x1商品单ID:6932138755838934988", "SKU-004"], ["普通测试商品 默认x1", ""]] as const) assert.equal(extractSkuCodeFromOrderRowText(raw), exp);
  assert.deepEqual([extractMaskedBuyerNameFromOrderRowText("待发货¥1.00熊*，1**********浙江省杭州市临安区锦北街道"), extractMaskedBuyerNameFromOrderRowText("¥49.00周小*，138****6611江苏省苏州市")], ["熊*", "周小*"]);
  assert.ok(JSON.parse(fs.readFileSync(path.join(PKG_DIR, "manifest.json"), "utf8")).host_permissions.includes("https://*.app.tcloudbase.com/*"));
  const cSrc = readAllTsFilesRecursive(path.join(PKG_DIR, "src/content")).map((f) => f.content).join("\n");
  for (const re of [/function findOpenOnlinePostDrawer/, /预估总报价/, /expressCardActive/, /寄件并发货\(\?:[\[\(（]/]) assert.match(cSrc, re);
  const bgSrc = readAllTsFilesRecursive(path.join(PKG_DIR, "src/background")).map((f) => f.content).join("\n");
  for (const re of [/province:\s*r\.province/, /city:\s*r\.city/, /maskedName:\s*r\.maskedName/, /maskedPhone:\s*r\.maskedPhone/]) assert.match(bgSrc, re);
  assert.doesNotMatch(bgSrc, /buyerProvince:\s*r\.province/);
});

test("12. [S6-01] Alarm survival on cold start (diff-only) & CST catch-up window scheduler", async () => {
  const { alarms, alarmOps } = installMockChromeEnv(), base = { ...DEFAULT_COPILOT_SETTINGS, autopilotEnabled: true, orderSyncIntervalMin: 30 };
  assert.deepEqual([(await syncAlarms(base)).created.sort(), alarms.size], [[ALARM_DAILY_CLOCK, ALARM_ORDER_SYNC].sort(), 2]);
  alarmOps.length = 0;
  const s2 = await syncAlarms(base), s3 = await syncAlarms({ ...base, orderSyncIntervalMin: 15 });
  assert.deepEqual([s2.created, s2.cleared, s2.unchanged.sort(), alarmOps.length, s3.created, s3.unchanged], [[], [], [ALARM_DAILY_CLOCK, ALARM_ORDER_SYNC].sort(), 2, [ALARM_ORDER_SYNC], [ALARM_DAILY_CLOCK]]);
  const [t0934, t1542] = [Date.parse("2026-12-06T09:34:00+08:00"), Date.parse("2026-12-06T15:42:00+08:00")], sched = { reconcileTimeCst: "09:30", dispatchTimeCst: "15:30" };
  assert.deepEqual([
    decideScheduledDailyTask({ nowMs: t0934, settings: sched, daily: { dateKey: "2026-12-06" } }),
    decideScheduledDailyTask({ nowMs: t0934, settings: sched, daily: { dateKey: "2026-12-06", reconcileDateKey: "2026-12-06" } }),
    decideScheduledDailyTask({ nowMs: t1542, settings: sched, daily: { dateKey: "2026-12-06", reconcileDateKey: "2026-12-06" } }),
    decideScheduledDailyTask({ nowMs: t1542, settings: sched, daily: { dateKey: "2026-12-06", reconcileDateKey: "2026-12-06", dispatchAttemptedDateKey: "2026-12-06" } }),
  ], ["reconcile", null, "dispatch", null]);
});

test("13. [S6-02] MV3 30s SW termination survival (persisted wave state machine) & alarm pause guards", async () => {
  for (const [p, exp] of [["paused_captcha", true], ["paused_circuit_breaker", true], ["paused_auth_expired", true], ["awaiting_confirm", true], ["idle", false]] as const) assert.equal(shouldBlockAlarmForPhase(p), exp);
  const storage = mkAuthedStorage({ autopilotEnabled: true, autopilotMode: "assist_fill" });
  const groups = [mkDispatchGroup("usr_w1", "ZJ26101", "6941000000000000101"), mkDispatchGroup("usr_w2", "ZJ26102", "6941000000000000102")];
  await withCloudMap({ "admin.listDoudianDispatchQueue": { groups, addressTodos: [] }, "admin.importDouyinLogistics": { pickupScheduledUpdated: 1, shippedUpdated: 0 } }, async () => {
    installMockChromeEnv({
      storage, reset: true,
      tabCmds: {
        P0_SCRAPE_AFTERSALES_DOM: () => ({ rows: [], completeness: mkComplete() }),
        P0_PREPARE_DISPATCH_GROUP: (cmd) => mkPrepareRes(cmd, { estimatedFreightFen: 280, primaryCarrier: "中通快递", fallbackCarrier: "韵达快递", selectedCarrierText: "中通快递" }),
        P0_SCRAPE_SHIPPED_WAYBILLS: () => ({ rows: [{ trackingNo: "ZT1234567890", externalOrderIds: ["6941000000000000101"], carrierLabel: "中通快递" }] }),
      },
    });
    assert.equal((await runDispatchWave()).ok, true);
    assert.deepEqual([getLiveState().phase, getLiveState().cursor, getLiveState().pendingConfirm?.weaverNo, storage[AUTOPILOT_STATE_KEY].queue.length], ["awaiting_confirm", 0, "ZJ26101", 2]);
    resetStateStoreMemoryForTest();
    assert.equal(getLiveState().pendingConfirm, null);
    let alarmRan = false;
    assert.deepEqual([(await handleAlarmEvent({ name: ALARM_ORDER_SYNC, scheduledTime: Date.now() }, { runAutoOrderSync: async () => { alarmRan = true; }, runAutoReconcile: async () => {}, runDispatchWave: async () => {} })).executed, alarmRan], ["skipped", false]);
    const s1 = await handleConfirmPendingDispatch("submit");
    assert.deepEqual([s1.acknowledged, getLiveState().phase, getLiveState().cursor, getLiveState().waveCompletedWeavers, getLiveState().pendingConfirm?.weaverNo], [true, "awaiting_confirm", 1, 1, "ZJ26102"]);
    resetStateStoreMemoryForTest();
    const s2 = await handleConfirmPendingDispatch("skip");
    assert.deepEqual([s2.acknowledged, getLiveState().phase, getLiveState().running, getLiveState().waveCompletedWeavers, getLiveState().waveSkippedWeavers], [true, "idle", false, 1, 1]);
  });
});

test("14. [S6-03] Gate 2 strict unique address lock: rejects stale selector, prefix collisions & persisted duplicates", () => {
  for (const ov of [{ selectedAddressText: "D1-HB26109-上一位织女" }, { matchedAddressOptions: ["D1-ZJ261080-张某"], selectedAddressText: "D1-ZJ261080-张某" }]) {
    const r = evaluateFourDispatchGates(mkGateInput(ov)); assert.deepEqual([r.allGreen, r.gates[1]!.passed], [false, false]);
  }
  const dup = evaluateFourDispatchGates(mkGateInput({ matchedAddressOptions: [], duplicateAddressDetected: true, verifiedUniqueCount: 2 }));
  assert.deepEqual([dup.allGreen, dup.gates[1]!.passed], [false, false]); assert.match(dup.gates[1]!.detail, /重复地址/);
  const ok = evaluateFourDispatchGates(mkGateInput({ matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueCount: 1 }));
  assert.deepEqual([ok.allGreen, ok.gates[1]!.passed], [true, true]);
});

test("15. [S6-04] Gate 5 triple bypass fix: aftersale order extraction, fail-closed pagination & prior cache retention", async () => {
  assert.deepEqual(extractAftersaleOrderIdsFromRowText("售后单号：7999000000000000001 | 订单编号：6941000000000000001 | 关联订单号：6941000000000000002 | 退款中"), ["6941000000000000001", "6941000000000000002"]);
  installMockChromeEnv({
    storage: { [AUTOPILOT_STATE_KEY]: { liveRefundedOrderIds: ["6941000000000000999"], exceptions: [], recentLogs: [] } }, reset: true,
    tabCmds: { P0_SCRAPE_AFTERSALES_DOM: () => ({ rows: [], completeness: mkComplete({ tableHeaderPresent: false, explicitEmptyStateVisible: false }) }) },
  });
  const res = await refreshLiveRefundsAndFlagMakingAlerts({ ...DEFAULT_COPILOT_SETTINGS, adminToken: "tok" });
  assert.deepEqual([res.completeGuard.canCommit, getLiveState().liveRefundedOrderIds], [false, ["6941000000000000999"]]);
});

test("16. [S6-05] Page-index-independent fingerprints & freight bill deduplication", () => {
  const fp1 = buildContentPageFingerprint(["JT1|配送费（预扣）|180|2026-12-06|B1"]);
  assert.equal(fp1, buildContentPageFingerprint(["JT1|配送费（预扣）|180|2026-12-06|B1"]));
  assert.doesNotMatch(fp1, /p\d+_r\d+/);
  for (const f of readAllTsFilesRecursive(path.join(PKG_DIR, "src/content"))) assert.doesNotMatch(f.content, /p\$\{pageIndex\}/);
  const agg = aggregateScrapedBills([
    { trackingNo: "JT2221925614293", amountFen: 180, feeType: "配送费（预扣）", settlementTimestamp: "2026-12-06 10:00", billId: "B1" },
    { trackingNo: "JT2221925614293", amountFen: 180, feeType: "配送费（预扣）", settlementTimestamp: "2026-12-06 10:00", billId: "B1" },
    { trackingNo: "JT2221925614293", amountFen: 100, feeType: "配送费", settlementTimestamp: "2026-12-07 08:00", billId: "B2" },
    { trackingNo: "JT2221925614293", amountFen: 100, feeType: "配送费", settlementTimestamp: "2026-12-07 08:00", billId: "B2" },
  ]);
  assert.deepEqual([agg.errors, agg.duplicatesSkipped, agg.bills], [[], 2, [{ trackingNo: "JT2221925614293", totalCostFen: 280, lineCount: 2 }]]);
});

test("17. [S6-06] Filter pickup_scheduled packages & quarantine dirty_addr_changed / non-synced weavers", () => {
  const r = filterAndQuarantineDispatchGroups([
    mkDispatchGroup("w_mixed", "ZJ26101", "6941000000000000001,6941000000000000002", { doudianAddressAlias: "D1-ZJ26101-甲", packageCount: 2, pickupScheduledCount: 1, unscheduledCommaOrderIds: undefined, riskLevel: "same_sku", packages: [{ packageId: "p1", externalOrderIds: ["6941000000000000001"], skuSummary: "TZ-01x1", buyerCity: "杭州市", shipmentStatus: "pickup_scheduled", trackingNo: "ZT111" }, { packageId: "p2", externalOrderIds: ["6941000000000000002"], skuSummary: "TZ-01x1", buyerCity: "南京市" }] }),
    mkDispatchGroup("w_all_scheduled", "ZJ26102", "6941000000000000003", { doudianAddressAlias: "D1-ZJ26102-乙", pickupScheduledCount: 1, unscheduledCommaOrderIds: undefined, packages: [{ packageId: "p3", externalOrderIds: ["6941000000000000003"], skuSummary: "TZ-01x1", buyerCity: "苏州市", shipmentStatus: "pickup_scheduled", trackingNo: "ZT222" }] }),
    mkDispatchGroup("w_dirty", "ZJ26103", "6941000000000000004", { doudianAddressAlias: "D1-ZJ26103-丙", doudianAddrSyncState: "dirty_addr_changed", unscheduledCommaOrderIds: undefined }),
  ]);
  assert.deepEqual([r.skippedAlreadyScheduledCount, r.runnable.length, r.runnable[0]!.weaverId, r.runnable[0]!.commaOrderIds, r.quarantined.length, r.quarantined[0]!.weaverId], [1, 1, "w_mixed", "6941000000000000002", 1, "w_dirty"]);
});

test("18. [S6-07] Synchronous mutex, memoized cold-start hydration (zero inbox wipe) & serialized storage queue", async () => {
  const storage: Record<string, any> = { [AUTOPILOT_STATE_KEY]: { exceptions: [{ id: "persisted:1", kind: "system_error", severity: "warn", title: "旧异常", detail: "必须保留", createdAt: 1 }], recentLogs: [], liveRefundedOrderIds: ["6941000000000000777"] } };
  installMockChromeEnv({ storage, reset: true });
  assert.deepEqual([tryAcquireWorkflowLockSync("dispatch_wave"), tryAcquireWorkflowLockSync("auto_order_sync")], [true, false]);
  releaseWorkflowLock("dispatch_wave"); assert.equal(tryAcquireWorkflowLockSync("auto_order_sync"), true); releaseWorkflowLock("auto_order_sync");
  await Promise.all(Array.from({ length: 8 }, (_, idx) => upsertException({ id: `concurrent:${idx}`, kind: "dispatch_blocked", severity: "warn", title: `异常 ${idx}`, detail: `详情 ${idx}`, createdAt: idx + 10 }, false)));
  await persistAutopilotState(); await ensureHydrated();
  assert.deepEqual([getLiveState().exceptions.length, getLiveState().exceptions.some((e) => e.id === "persisted:1"), storage[AUTOPILOT_STATE_KEY].exceptions.length], [9, true, 9]);
});

test("19. [S6-08 ~ S6-18] Hardening checks: disabled-button/post-click submit, Lock1 fail-closed, auth/URL/PII/carrier/Gate4", async () => {
  const opSrc = fs.readFileSync(path.join(PKG_DIR, "src/content/onlinePost.ts"), "utf8"), dpSrc = fs.readFileSync(path.join(PKG_DIR, "src/content/domPrimitives.ts"), "utf8");
  assert.match(dpSrc, /function findClickableButtonByText/); assert.match(dpSrc, /aria-disabled/); assert.match(opSrc, /ambiguous:\s*true/); assert.match(opSrc, /hasVisibleSubmitSuccessToast/);
  const lock1 = evaluateAddressDeleteLocks({ targetWeaverNo: "ZJ26108", inFlightPackageCount: null, rows: [mkAddrRow({ rowKey: "r1", first5ColsText: "D1-ZJ26108-林织巧 | 浙江省", fullRowText: "D1-ZJ26108-林织巧 浙江省", weaverNo: "ZJ26108", isRemoteNoRecord: false })] });
  assert.deepEqual([lock1.safeToDelete, lock1.locks[0]!.passed], [false, false]);

  const encJwt = (exp: number) => `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "admin", exp })).toString("base64url")}.sig`;
  const now = Date.parse("2026-12-06T15:00:00+08:00"), [soon, okSec] = [now + 15 * 60_000, Math.floor((now + 90 * 60_000) / 1000)];
  assert.deepEqual([decodeJwtExpMs(encJwt(soon)), decodeJwtExpMs(encJwt(okSec)), isTokenExpiringSoon(soon, 30 * 60_000, now), isTokenExpiringSoon(okSec * 1000, 30 * 60_000, now)], [soon, okSec * 1000, true, false]);
  for (const [u, ok] of [["https://api.example.com/wxtz-api", true], ["http://127.0.0.1:3880/wxtz-api", true], ["http://localhost:3880/wxtz-api", true], ["http://evil.example.com/wxtz-api", false], ["javascript:alert(1)", false]] as const) assert.equal(isAllowedExternalEndpointUrl(u), ok);
  const red = redactSensitiveText("D1-ZJ26108-林织巧 13812345678 浙江省杭州市西湖区文三路88号2栋301室");
  assert.doesNotMatch(red, /文三路|301室|13812345678/); assert.match(red, /ZJ26108/); assert.match(red, /\[REDACTED_ADDR\]/);

  let [auth, body]: [string, any] = ["", {}];
  await withMockFetch((_u, req, init) => ((auth = String(init?.headers?.Authorization ?? "")), (body = req), jsonResp({ ok: true, data: { pong: true } })), async () => {
    await invokeWxtzApi("https://api.example.com/wxtz-api", "secret.jwt.token", "admin.overview", {});
    assert.deepEqual([auth, body.adminToken], ["Bearer secret.jwt.token", "secret.jwt.token"]);
  });
  for (const [raw, norm] of [["内蒙古", "内蒙古自治区"], ["广西", "广西壮族自治区"], ["新疆", "新疆维吾尔自治区"], ["北京", "北京市"], ["浙江", "浙江省"]] as const) assert.equal(normalizeProvinceName(raw), norm);
  assert.equal(parseCstDateTimeMs("揽件时间：2026-12-06 16:30:00"), Date.parse("2026-12-06T16:30:00+08:00"));
  assert.notEqual(extractMaskedBuyerNameFromOrderRowText("无买家信息", "6941000000000000001"), extractMaskedBuyerNameFromOrderRowText("无买家信息", "6941000000000000002"));
  assert.ok(normalizeCarrierCode("ready") !== "yunda" && normalizeCarrierCode("transfer") !== "shunfeng" && normalizeCarrierCode("adjust") !== "jd");
  assert.deepEqual([normalizeCarrierCode("JT"), normalizeCarrierCode("ZTO")], ["jtexpress", "zhongtong"]);
  const dec = decideDispatchRecovery({ report: evaluateFourDispatchGates(mkGateInput({ matchedAddressOptions: ["D1-HB26109-错人"], selectedAddressText: "D1-HB26109-错人", estimatedFreightFen: 900 })), weaverAlias: "D1-ZJ26108-林织巧", primaryCarrier: "中通快递", fallbackCarrier: "韵达快递", maxFreightFen: 600, l1MinConfidence: 0.95, modelProposal: { action: "switch_carrier", carrierName: "", confidence: 0.99, reason: "empty" } });
  assert.equal(dec.route, "escalate_l3"); if (dec.route === "escalate_l3") assert.equal(dec.kind, "dispatch_blocked");
  const zf = evaluateFourDispatchGates(mkGateInput({ estimatedFreightFen: 0 }));
  assert.equal(zf.gates[3]!.passed, false); assert.match(zf.gates[3]!.detail, /计价异常|禁止下单/); assert.doesNotMatch(zf.gates[3]!.detail, /≤ 上限/);
});

test("20. [Audit #3] Aftersale status classification parity with CSV parser & fail-closed on unrecognized status", () => {
  for (const [st, exp] of [
    ["售后关闭", "closed"], ["退款关闭", "closed"], ["买家已撤销", "closed"], ["已撤销", "closed"], ["已取消", "closed"], ["商家已拒绝", "closed"], ["已拒绝", "closed"],
    ["退款成功", "refunded"], ["售后完成", "refunded"], ["已退款", "refunded"],
    ["待商家处理", "refunding"], ["退款中", "refunding"], ["售后处理中", "refunding"], ["待买家退货", "refunding"], ["退货中", "refunding"], ["待商家收货", "refunding"], ["待平台处理", "refunding"],
    ["神秘新状态XYZ", "unknown"],
  ] as const) {
    assert.equal(classifyAftersaleStatusText(st, { isFullRowText: false }).status, exp);
    const csv = mapDouyinRefundRows([["订单号", "售后状态", "原因"], ["6941000000000000101", st, "测试"]]);
    if (exp === "closed") assert.deepEqual([csv.errors.length, csv.rows.length, csv.skippedClosedCount], [0, 0, 1]);
    else if (exp === "unknown") assert.deepEqual([csv.errors.length > 0, csv.rows.length], [true, 0]);
    else assert.deepEqual([csv.errors.length, csv.rows.length, csv.rows[0]!.refundStatus], [0, 1, exp]);
  }
  for (const [txt, exp] of [
    ["售后单号：7990000000000000001 | 订单编号：6941000000000000101 | 退货退款 | 售后关闭", "closed"],
    ["售后单号：7990000000000000002 | 订单编号：6941000000000000102 | 仅退款 | 买家已撤销", "closed"],
    ["售后单号：7990000000000000003 | 订单编号：6941000000000000103 | 仅退款 | 待商家处理 | 原因：拍错了想取消", "refunding"],
    ["售后单号：7990000000000000004 | 订单编号：6941000000000000104 | 商家已拒绝，待平台介入", "refunding"],
    ["售后单号：7990000000000000005 | 订单编号：6941000000000000105 | 仅退款 | 神秘新状态XYZ", "unknown"],
  ] as const) assert.equal(classifyAftersaleStatusText(txt, { isFullRowText: true }).status, exp);
  const g = verifyPageCompletenessForZeroRefund(3, mkComplete({ explicitEmptyStateVisible: false, unrecognizedStatusCount: 1 }));
  assert.equal(g.canCommit, false); assert.match(g.blockReason ?? "", /无法识别状态/);
});

test("21. [Audit #1 & #2] awaiting_confirm notifies, expires after 30m TTL to unblock alarms, and confirm_countdown re-scans live refunds before submit", async () => {
  const ORDER = "6941000000000000501", groups = [mkDispatchGroup("usr_w501", "ZJ26501", ORDER)], notifs: Array<{ id: string; title: string }> = [];
  let afRows: Array<{ externalOrderId: string; refundStatus: "refunding" | "refunded"; rawStatusText: string }> = [], [targeted, full, submits] = [0, 0, 0];
  await withCloudMap({ "admin.listDoudianDispatchQueue": { groups, addressTodos: [] } }, async () => {
    installMockChromeEnv({
      storage: mkAuthedStorage({ autopilotEnabled: true, adminTokenExpiresAt: Date.now() + 72 * 3_600_000, autopilotMode: "confirm_countdown" }), reset: true,
      tabCmds: {
        P0_QUERY_AFTERSALES_BY_ORDERS: () => (targeted++, { rows: afRows, queried: true, completeness: mkComplete({ explicitEmptyStateVisible: !afRows.length }) }),
        P0_SCRAPE_AFTERSALES_DOM: () => (full++, { rows: afRows, completeness: mkComplete({ explicitEmptyStateVisible: !afRows.length }) }),
        P0_PREPARE_DISPATCH_GROUP: (cmd) => mkPrepareRes(cmd, { primaryCarrier: "中通快递", fallbackCarrier: "韵达快递", selectedCarrierText: "中通快递", estimatedFreightFen: 290 }),
        P0_VERIFY_AND_SUBMIT_DISPATCH: (cmd) => (submits++, { submitted: true, reason: "ok", report: evaluateFourDispatchGates(mkGateInput({ targetOrderIds: cmd.payload.targetOrderIds, selectedOrderIds: cmd.payload.targetOrderIds, weaverNo: cmd.payload.weaverNo })) }),
        P0_SCRAPE_SHIPPED_WAYBILLS: () => ({ rows: [] }),
      },
    });
    (globalThis as any).chrome.notifications = { create: (id: string, opts: { title: string }) => notifs.push({ id, title: opts.title }) };
    await runDispatchWave();
    assert.deepEqual([getLiveState().phase, full, notifs.some((n) => n.id.includes("awaiting_confirm")), isPendingConfirmExpired(getLiveState(), Date.now() + 10 * 60_000), isPendingConfirmExpired(getLiveState(), Date.now() + CONFIRM_WAIT_LEASE_TTL_MS + 1000)], ["awaiting_confirm", 0, true, false, true]);

    afRows = [{ externalOrderId: ORDER, refundStatus: "refunding", rawStatusText: "待商家处理" }];
    const cRes = await handleConfirmPendingDispatch("submit");
    assert.deepEqual([cRes.acknowledged, targeted, submits, getLiveState().waveSkippedWeavers, getLiveState().exceptions.some((e) => e.kind === "refund_blocked" && e.externalOrderId === ORDER)], [true, 1, 0, 1, true]);

    afRows = []; getLiveState().liveRefundedOrderIds = []; notifs.length = 0;
    await runDispatchWave(); assert.equal(getLiveState().phase, "awaiting_confirm");
    const realNow = Date.now, later = realNow() + 26 * 3_600_000;
    Date.now = () => later;
    try {
      resetStateStoreMemoryForTest(); let ran = false;
      const aRes = await handleAlarmEvent({ name: ALARM_ORDER_SYNC, scheduledTime: later }, { runAutoOrderSync: async () => { ran = true; }, runAutoReconcile: async () => {}, runDispatchWave: async () => {} }, later);
      assert.deepEqual([aRes.executed, ran, getLiveState().phase, getLiveState().running, getLiveState().exceptions.some((e) => e.id.startsWith("confirm_expired:"))], ["order_sync", true, "idle", false, true]);
      assert.deepEqual([(await handleConfirmPendingDispatch("submit")).acknowledged, submits], [false, 0]);
    } finally { Date.now = realNow; }
  }, { ok: true, data: { found: false } });
});

test("22. [Audit #4] Silent background tasks use a dedicated inactive workerTabId and never hijack the operator's active tab", async () => {
  await withCloudMap({ "admin.getCopilotStateSnapshot": mkEmptySnapshot() }, async () => {
    const { tabMap, updatedTabIds, activatedTabIds } = installMockChromeEnv({
      storage: mkAuthedStorage(), multiTab: true, tabUrl: DOUDIAN_PAGE_URLS.address_list, reset: true,
      tabCmds: {
        P0_SCRAPE_ONLINE_POST_PENDING: () => ({ rows: [], warnings: [], completeness: mkComplete() }),
        P0_SCRAPE_ORDERS_DOM: () => ({ rows: [], warnings: [], completeness: mkComplete() }),
        P0_SCRAPE_AFTERSALES_DOM: () => ({ rows: [], completeness: mkComplete() }),
      },
    });
    assert.equal((await runAutoOrderSync()).ok, true);
    assert.deepEqual([tabMap.get(101)!.url, tabMap.get(101)!.active, updatedTabIds.includes(101), activatedTabIds, getLiveState().workerTabId, tabMap.get(201)!.url, tabMap.size], [DOUDIAN_PAGE_URLS.address_list, true, false, [], 201, DOUDIAN_PAGE_URLS.online_post, 2]);
    assert.equal((await ensureDoudianPage("aftersale_list", 500, 101, { background: true, avoidTabId: 101 })).tabId, 201);
  });
});

test("23. [Audit #7 & #9] Unrelated exception dismissal preserves pause phase & confirm error resets running state", async () => {
  const storage = mkAuthedStorage({ autopilotMode: "confirm_countdown" });
  installMockChromeEnv({ storage, reset: true });
  await upsertException({ id: "refund_block:usr_1", kind: "refund_blocked", severity: "critical", title: "退单拦截", detail: "已拦停" }, false);
  await pauseAutopilot("paused_captcha", { id: "captcha:pre_dispatch_refund", kind: "captcha", severity: "critical", title: "遇安全验证", detail: "请划滑块" });
  assert.deepEqual([getLiveState().phase, (await resolveExceptionState("refund_block:usr_1")).resumed, getLiveState().phase, (await resolveExceptionState("captcha:pre_dispatch_refund")).resumed, getLiveState().phase], ["paused_captcha", false, "paused_captcha", true, "idle"]);
  assert.deepEqual([canResumeFromResolvedException("paused_circuit_breaker", { id: "system:orders_truncated", kind: "system_error" }, [{ id: "system:circuit_breaker", kind: "system_error" }]), canResumeFromResolvedException("paused_circuit_breaker", { id: "system:circuit_breaker", kind: "system_error" }, [])], [false, true]);

  let shouldThrow = false;
  await withCloudMap({ "admin.listDoudianDispatchQueue": { groups: [mkDispatchGroup("usr_w9", "ZJ26901", "6941000000000000901")], addressTodos: [] } }, async () => {
    installMockChromeEnv({
      storage, reset: true,
      tabCmds: {
        P0_SCRAPE_AFTERSALES_DOM: () => ({ rows: [], completeness: mkComplete() }),
        P0_PREPARE_DISPATCH_GROUP: (cmd) => mkPrepareRes(cmd, { primaryCarrier: "中通快递", fallbackCarrier: "韵达快递", selectedCarrierText: "中通快递", estimatedFreightFen: 290 }),
        P0_VERIFY_AND_SUBMIT_DISPATCH: () => { if (shouldThrow) throw new Error("页面脚本断开连接"); return {}; },
      },
    });
    await runDispatchWave(); assert.equal(getLiveState().phase, "awaiting_confirm"); shouldThrow = true;
    await assert.rejects(() => handleConfirmPendingDispatch("submit"), /页面脚本断开连接/);
    assert.deepEqual([getLiveState().running, getLiveState().phase, getLiveState().leaseUntilMs, getLiveState().exceptions.some((e) => e.id === "system:confirm_dispatch_error")], [false, "idle", undefined, true]);
  }, { ok: true, data: { found: false } });
});

test("24. [Audit #5 & #8] getVisibleBlockingModals ignores open drawer carrier text & post-click submit alerts are always ambiguous", async () => {
  const opSrc = fs.readFileSync(path.join(PKG_DIR, "src/content/onlinePost.ts"), "utf8");
  assert.doesNotMatch(opSrc, /ambiguous:\s*false/); assert.match(opSrc, /targetIds\.every\(\(id\)\s*=>\s*!remainingIds\.has\(id\)\)/);
  const root = new FakeElement("div"), drawer = new FakeElement("div", { className: "arco-drawer-wrapper", attrs: { role: "dialog" }, textContent: "发货地址 D1-ZJ26108-林织巧 发货物流商 中通快递 部分地区超区 预估总报价 ¥2.90 寄件并发货" });
  root.append(new FakeElement("input", { attrs: { id: "order_id" } }), drawer);
  await withFakeDom(root, () => {
    assert.deepEqual(getVisibleBlockingModals(), []);
    drawer.append(new FakeElement("div", { attrs: { role: "alert" }, textContent: "余额不足，无法下单" }));
    const alerts = getVisibleBlockingModals(); assert.equal(alerts.length, 1); assert.match(alerts[0]!, /余额不足/);
    drawer.children = [];
    drawer.append(new FakeElement("div", { className: "aurora-alert aurora-alert-info index-module_tip__E5bIb", attrs: { role: "alert" }, textContent: "发起寄件后请将运单号后4位标记在包裹上，商家可以选择自行打印面单或者由快递员打印面单" }));
    assert.deepEqual(getVisibleBlockingModals(), []);
  }, { href: DOUDIAN_PAGE_URLS.online_post });
});

test("25. [Live Exp #3 & #6] Per-package freight check passes 2x¥3.39=¥6.78 and blocks mixed [¥2.80, ¥9.00] hidden under average", () => {
  const pair = { targetOrderIds: ["6932147748391452620", "6932141050511392716"], selectedOrderIds: ["6932147748391452620", "6932141050511392716"], maxFreightFen: 600 };
  const ok = evaluateFourDispatchGates(mkGateInput({ ...pair, estimatedFreightFen: 678, perPackageFreightFen: [339, 339] }));
  const mixed = evaluateFourDispatchGates(mkGateInput({ ...pair, estimatedFreightFen: 1180, perPackageFreightFen: [280, 900] }));
  assert.deepEqual([ok.allGreen, ok.maxSinglePackageFreightFen, mixed.allGreen, mixed.gates[3]!.passed, mixed.maxSinglePackageFreightFen, evaluateFourDispatchGates(mkGateInput({ ...pair, estimatedFreightFen: 800, perPackageFreightFen: [339, 339] })).allGreen], [true, 339, false, false, 900, false]);
});

test("26. [Live Exp #1, #5, #6] Cancelled waybill filter, completed parcel anomaly filter, and buyer-note/risk-tag detector", () => {
  for (const [t, exp] of [["321509974848155韵达快递 | 商家取消快递员：吴刚 取消原因：不想寄/下错单了 | 已发货售后待处理", true], ["JT2221925614293极兔速递 | 商家取消 | 已关闭退款成功", true], ["321510017570620韵达快递 | 待揽收快递员：陆宣红 | 已发货-", false]] as const) assert.equal(isCancelledShippedWaybillText(t), exp);
  for (const [t, exp] of [["即将发运超时已完结揽收超时已完结", []], ["即将揽收超时已完结", []], ["无异常", []], ["即将揽收超时已完结 滞留", ["滞留"]], ["即将发运超时", ["即将发运超时"]]] as const) assert.deepEqual(extractActiveParcelAnomalies(t), [...exp]);
  assert.deepEqual([detectOrderRowRiskFlags("待发货- | 1件 | 【钩织花】【003号】", ""), detectOrderRowRiskFlags("待发货- | 1件", "-"), detectOrderRowRiskFlags("待发货- | 双地址 | 推迟发货", "")], [[], [], ["双地址", "推迟发货"]]);
  const nf = detectOrderRowRiskFlags("待发货- | 已改地址 | 1件", "不要发韵达请发顺丰");
  assert.ok(nf.some((f) => f.includes("留言/备注")) && nf.includes("已改地址"));
});

test("27. [Live Exp On-Demand Missing-Order Attribution] Auto-refunded or already-shipped order dropped cleanly; remaining orders ship", async () => {
  const [O1, O2, O3, O4] = ["6941000000000000701", "6941000000000000702", "6941000000000000703", "6941000000000000704"];
  const groups = [mkDispatchGroup("usr_w701", "ZJ26701", `${O1},${O2},${O3}`, { packageCount: 3, unscheduledPackageCount: 3, packages: [{ packageId: "p1", externalOrderIds: [O1], bagQrCode: "BAG-1", skuSummary: "TZ-01x1", buyerCity: "杭州市" }, { packageId: "p2", externalOrderIds: [O2], bagQrCode: "BAG-2", skuSummary: "TZ-01x1", buyerCity: "苏州市" }, { packageId: "p3", externalOrderIds: [O3], bagQrCode: "BAG-3", skuSummary: "TZ-01x1", buyerCity: "南京市" }] }), mkDispatchGroup("usr_w702", "ZJ26702", O4)];
  const [syncedRef, syncedShip, submitted]: [string[], string[], string[][]] = [[], [], []];
  await withCloudMap({
    "admin.listDoudianDispatchQueue": { groups, addressTodos: [] },
    "admin.commitDouyinCsv": (p) => ((p.refundRows ?? []).forEach((r: any) => syncedRef.push(r.externalOrderId)), { createdPackages: 0, cancelledPreMake: 1 }),
    "admin.importDouyinLogistics": (p) => ((p.rows ?? []).forEach((r: any) => syncedShip.push(r.externalOrderId)), { pickupScheduledUpdated: 1, shippedUpdated: 0 }),
  }, async () => {
    installMockChromeEnv({
      storage: mkAuthedStorage({ autopilotMode: "full_auto", minPaceDelayMs: 1500, maxPaceDelayMs: 1500 }), reset: true,
      tabCmds: {
        P0_PREPARE_DISPATCH_GROUP: (cmd) => {
          const ids: string[] = cmd.payload.targetOrderIds, present = ids.filter((id) => id === O2), missing = ids.filter((id) => id !== O2), alias = cmd.payload.doudianAddressAlias;
          return { report: evaluateFourDispatchGates(mkGateInput({ targetOrderIds: ids, selectedOrderIds: present, weaverNo: cmd.payload.weaverNo, matchedAddressOptions: missing.length ? [] : [alias], selectedAddressText: missing.length ? "" : alias, primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", selectedCarrierText: "韵达快递", estimatedFreightFen: 339, perPackageFreightFen: missing.length ? undefined : [339] })), steps: [], verifiedUniqueAddressCount: missing.length ? 0 : 1, matchedAddressOptions: missing.length ? [] : [alias], foundOrderIds: present, missingOrderIds: missing, riskFlaggedOrders: [], rowRefundedOrderIds: [] };
        },
        P0_SCRAPE_SHIPPED_WAYBILLS: (cmd) => ({ rows: (cmd.payload?.orderIds ?? []).includes(O3) ? [{ trackingNo: "321510019999999", externalOrderIds: [O3], carrierLabel: "韵达快递" }] : [] }),
        P0_QUERY_AFTERSALES_BY_ORDERS: (cmd) => { const rows = cmd.payload.orderIds.includes(O1) ? [{ externalOrderId: O1, refundStatus: "refunded", rawStatusText: "退款成功" }] : []; return { rows, queried: true, completeness: mkComplete({ explicitEmptyStateVisible: !rows.length }) }; },
        P0_VERIFY_AND_SUBMIT_DISPATCH: (cmd) => (submitted.push(cmd.payload.targetOrderIds), { submitted: true, reason: "ok", report: evaluateFourDispatchGates(mkGateInput({ targetOrderIds: cmd.payload.targetOrderIds, selectedOrderIds: cmd.payload.targetOrderIds, weaverNo: cmd.payload.weaverNo, primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", selectedCarrierText: "韵达快递", estimatedFreightFen: 339 })) }),
      },
    });
    assert.deepEqual([(await runDispatchWave()).ok, submitted, syncedRef, syncedShip, getLiveState().exceptions.some((e) => e.id === "dispatch_blocked:usr_w702")], [true, [[O2]], [O1], [O3], true]);
  }, { ok: true, data: { found: false } });
});

test("28. [Live Exp Risk Guards] Switch-violation pre-flight blocks wave; collision_high_risk downgrades full_auto to manual confirm", async () => {
  const col = mkDispatchGroup("usr_col", "ZJ26801", "6941000000000000801,6941000000000000802", { packageCount: 2, unscheduledPackageCount: 2, riskLevel: "collision_high_risk", packages: [{ packageId: "pc1", externalOrderIds: ["6941000000000000801"], bagQrCode: "BAG-A", skuSummary: "SKU-001x1", buyerCity: "杭州市" }, { packageId: "pc2", externalOrderIds: ["6941000000000000802"], bagQrCode: "BAG-B", skuSummary: "SKU-002x1", buyerCity: "杭州市" }] });
  let submits = 0;
  await withCloudMap({ "admin.listDoudianDispatchQueue": { groups: [col], addressTodos: [] } }, async () => {
    installMockChromeEnv({ storage: mkAuthedStorage({ autopilotMode: "full_auto" }), reset: true, tabCmds: { P0_PREPARE_DISPATCH_GROUP: (cmd) => mkPrepareRes(cmd, { estimatedFreightFen: 678, perPackageFreightFen: [339, 339] }), P0_VERIFY_AND_SUBMIT_DISPATCH: () => (submits++, { submitted: true, reason: "ok", report: {} }) } });
    await upsertException({ id: "switch:auto_merge", kind: "switch_violation", severity: "critical", title: "自动合并开关为开", detail: "请关闭" }, false);
    const blk = await runDispatchWave(); assert.deepEqual([blk.ok, submits], [false, 0]); assert.match(blk.summary, /防呆开关/);
    await resolveExceptionState("switch:auto_merge");
    const ok = await runDispatchWave(); assert.deepEqual([ok.ok, submits, getLiveState().phase], [true, 0, "awaiting_confirm"]); assert.match(getLiveState().pendingConfirm?.riskWarning ?? "", /同城多款混发高危组/);
  });
});

test("29. [v0.4.0 Real-Time Extractors] Countdown deadline, courier phone, dynamic cutoff, state-diff sets, and blocked/JD carrier routing", () => {
  const now = Date.UTC(2026, 11, 7, 6, 0, 0);
  assert.equal(parsePromisedShipDeadlineMs("承诺发货27小时07分钟59秒内发货及揽收 2026/12/06 18:46:02", now), now + ((27 * 60 + 7) * 60 + 59) * 1000);
  assert.deepEqual(extractCourierMetaFromShippedRowText("待揽收 快递员：陆宣红，15758841339 网点电话：0571-28218472"), { courierName: "陆宣红", courierPhone: "15758841339", stationPhone: "0571-28218472" });
  assert.deepEqual([extractCarrierCutoffFromCardText("京东物流 每单 ¥7.2 起 19:30前下单，当日揽收"), extractCarrierCutoffFromCardText("韵达快递 每单 ¥3.83 起 17:00前下单，当日揽收"), extractDoudianOrderTags("催发货 明日达 预约发货"), computeStateDiffOrderSets(["A", "B", "C"], ["B", "D"])], [{ hour: 19, minute: 30 }, { hour: 17, minute: 0 }, ["预约发货", "催发货", "明日达"], { newOrderIds: ["A", "C"], vanishedOrderIds: ["D"] }]);

  const cards = [
    { carrierName: "韵达快递", carrierCode: "yunda", priceFen: 339, cutoff: { hour: 17, minute: 0 } }, { carrierName: "极兔速递", carrierCode: "jtexpress", priceFen: 344, cutoff: { hour: 17, minute: 0 } },
    { carrierName: "中通快递", carrierCode: "zhongtong", priceFen: 409, cutoff: { hour: 17, minute: 0 } }, { carrierName: "京东物流", carrierCode: "jd", priceFen: 720, cutoff: { hour: 19, minute: 30 } },
  ];
  assert.deepEqual([
    selectBestAllowedCarrierFromCards(cards, { primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", blockedCarriers: ["yunda"] })?.carrierCode,
    selectBestAllowedCarrierFromCards(cards, { primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", excludedCarriers: ["yunda", "zhongtong"] })?.carrierCode,
    selectBestAllowedCarrierFromCards(cards, { primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", preferJdUrgentRelay: true })?.carrierCode,
  ], ["zhongtong", "jtexpress", "jd"]);
  assert.equal(evaluateFourDispatchGates(mkGateInput({ primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", selectedCarrierText: "京东物流", preferJdUrgentRelay: true, estimatedFreightFen: 720, maxFreightFen: 600 })).allGreen, true);
  const blk = evaluateFourDispatchGates(mkGateInput({ primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", selectedCarrierText: "韵达快递", blockedCarriers: ["yunda"], estimatedFreightFen: 339, maxFreightFen: 600 }));
  assert.deepEqual([blk.allGreen, blk.gates[2]!.passed], [false, false]);
  const d = deduplicateScrapedLogistics([{ trackingNo: "321510017570620", externalOrderIds: ["6932132695728619468"], carrierCode: "yunda", courierName: "陆宣红", courierPhone: "15758841339", stationPhone: "0571-28218472" }]);
  assert.deepEqual([d.rows[0]!.courierName, d.rows[0]!.courierPhone], ["陆宣红", "15758841339"]);
});

test("30. [v0.4.0 Single-Page State-Diff Self-Healing] Ingests new orders, auto-reships no-show, syncs 4-color flag, and signals instant dispatch", async () => {
  const [committed, reshipped, flags, logistics]: [any[], any[], any[], any[]] = [[], [], [], []];
  await withCloudMap({
    "admin.getCopilotStateSnapshot": mkEmptySnapshot({
      knownActiveExternalOrderIds: ["6941000000000000902"], readyDispatchGroups: [mkDispatchGroup("usr_w9", "ZJ26901", "6941000000000000905")],
      autoReshipTasks: [{ packageId: "pkg_reship_1", externalOrderIds: ["6941000000000000903"], weaverId: "usr_w9", weaverNo: "ZJ26901", doudianAddressAlias: "D1-ZJ26901-王织女", trackingNo: "YD_OLD_1", failedCarrierCode: "yunda", excludedCarriers: ["yunda"], blockedCarriers: [], preferJdUrgentRelay: false, reason: "织女反馈快递员未上门" }],
      flagSyncTasks: [{ packageId: "pkg_flag_1", externalOrderIds: ["6941000000000000901"], flagColor: "yellow" }], pickupTrackingOrderIds: ["6941000000000000904"],
    }),
    "admin.previewDouyinCsv": { valid: true, blockingErrors: [] },
    "admin.commitDouyinCsv": (p) => (committed.push(p), { createdPackages: 1, autoDispatchedCount: 1, cancelledPreMake: 0, earlyRefundChoiceQueued: 1 }),
    "admin.importDouyinLogistics": (p) => (logistics.push(...(p.rows ?? [])), { pickupScheduledUpdated: 0, shippedUpdated: 1 }),
    "admin.recordAutoReship": (p) => (reshipped.push(p), { carrierAutoBlocked: "yunda" }),
    "admin.recordSyncedDoudianFlags": (p) => (flags.push(...(p.items ?? [])), { updatedCount: 1 }),
  }, async () => {
    installMockChromeEnv({
      storage: mkAuthedStorage({ autopilotMode: "full_auto", enableInternalFlagSync: true, enableZeroHumanAutoReship: true }), reset: true,
      tabCmds: {
        P0_SCRAPE_ONLINE_POST_PENDING: () => ({ rows: [{ externalOrderId: "6941000000000000901", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4900, province: "浙江省", city: "杭州市", maskedName: "陈*", maskedPhone: "130****0001", promisedShipDeadlineAt: Date.now() + 24 * 3600_000, doudianRiskTags: ["催发货"] }], warnings: [], completeness: mkComplete({ explicitEmptyStateVisible: false }) }),
        P0_SCRAPE_SHIPPED_WAYBILLS: (cmd) => ({ rows: cmd.payload?.orderIds?.includes("6941000000000000904") ? [{ trackingNo: "JT_PICKED_1", externalOrderIds: ["6941000000000000904"], carrierCode: "jtexpress", courierName: "陆宣红", courierPhone: "15758841339", pickedUpAtMs: Date.now(), statusText: "已揽收" }] : [] }),
        P0_QUERY_AFTERSALES_BY_ORDERS: () => ({ queried: true, rows: [{ externalOrderId: "6941000000000000902", refundStatus: "refunded", rawStatusText: "退款成功" }], completeness: mkComplete({ explicitEmptyStateVisible: false }) }),
        P0_CANCEL_AND_RESHIP_ORDER: () => ({ reshipped: true, reason: "已自动换发极兔", newTrackingNo: "JT_NEW_888", newCarrierCode: "jtexpress", courierName: "陈师傅", courierPhone: "13900009999" }),
        P1_APPLY_INTERNAL_FLAGS: (cmd) => ({ applied: true, count: cmd.payload.orderIds.length, reason: "ok" }),
      },
    });
    const res = await runAutoOrderSync();
    assert.deepEqual([res.ok, res.shouldTriggerDispatch, committed.length, committed[0].autoDispatchNow, committed[0].enableEarlyMakeRefundChoice, committed[0].orderRows[0].externalOrderId, committed[0].refundRows[0].externalOrderId, logistics[0].courierPhone, reshipped.length, reshipped[0].newTrackingNo, flags.length, flags[0].flagColor], [true, true, 1, true, true, "6941000000000000901", "6941000000000000902", "15758841339", 1, "JT_NEW_888", 1, "yellow"]);
  });
});

test("31. [v0.4.1 Zero-Touch Auth & Auto-Recovery] Pairing code, rolling 30d refresh, localhost bootstrap & auto-resume from captcha", async () => {
  const code = encodePairingCode({ endpointUrl: "https://wxtz.service.tcloudbase.com/wxtz-api", deviceId: "dev_0123456789abcdef", refreshToken: "wxtzrt_secret_refresh_token_123456" });
  const parsed = parsePairingCode(code);
  assert.deepEqual([code.startsWith("wxtz-pair:"), parsed?.endpointUrl, parsed?.deviceId, parsed?.refreshToken, parsePairingCode("wxtz-pair:invalid"), isLocalhostEndpointUrl("http://127.0.0.1:3880/wxtz-api"), isLocalhostEndpointUrl("https://evil.example.com/wxtz-api")], [true, "https://wxtz.service.tcloudbase.com/wxtz-api", "dev_0123456789abcdef", "wxtzrt_secret_refresh_token_123456", null, true, false]);
  assert.doesNotMatch(redactSensitiveText(`err ${code} tok wxtzrt_secret_refresh_token_123456`), /wxtzrt_secret|wxtz-pair:ey/);

  let refreshHits = 0;
  const storage = mkAuthedStorage({ endpointUrl: "https://wxtz.service.tcloudbase.com/wxtz-api", adminToken: "", deviceId: "dev_0123456789abcdef", refreshToken: "wxtzrt_old_refresh_token_999999", refreshTokenExpiresAt: Date.now() + 20 * 86_400_000 });
  await withMockFetch((u, req) => {
    if (u.endsWith("/__dev/bootstrap")) return jsonResp({ ok: true, apiUrl: "http://127.0.0.1:3880/wxtz-api", adminToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJsb2NhbCIsImV4cCI6MTk5OTk5OTk5OTAwMH0.sig_local" });
    if (req.action === "admin.refreshSession") { refreshHits++; return jsonResp({ ok: true, data: { token: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiIsImV4cCI6MTk5OTk5OTk5OTAwMH0.sig_fresh", expiresAt: Date.now() + 12 * 3_600_000, deviceId: "dev_0123456789abcdef", refreshToken: "wxtzrt_rotated_refresh_token_8888", refreshExpiresAt: Date.now() + 30 * 86_400_000 } }); }
    return jsonResp({ ok: true, data: {} });
  }, async () => {
    installMockChromeEnv({ storage, tabUrl: DOUDIAN_PAGE_URLS.online_post, reset: true });
    await pauseAutopilot("paused_auth_expired", { id: "auth:expired", kind: "auth_expired", severity: "critical", title: "过期", detail: "过期" });
    const [r1, r2] = await Promise.all([tryAutoConnectOrRefreshSession(), tryAutoConnectOrRefreshSession()]);
    assert.deepEqual([r1.connected, r2.connected, refreshHits, storage[SETTINGS_KEY].refreshToken, getLiveState().phase], [true, true, 1, "wxtzrt_rotated_refresh_token_8888", "idle"]);

    storage[SETTINGS_KEY] = { ...DEFAULT_COPILOT_SETTINGS, endpointUrl: "http://127.0.0.1:3880/wxtz-api", adminToken: "" };
    const local = await tryAutoConnectOrRefreshSession();
    assert.deepEqual([local.connected, local.method, storage[SETTINGS_KEY].adminToken.startsWith("eyJ")], [true, "local_bootstrap", true]);
    await pauseAutopilot("paused_captcha", { id: "captcha:online_post", kind: "captcha", severity: "critical", title: "滑块", detail: "滑块" });
    const rec = await tryAutoRecoverPausedState(undefined, { force: true, triggerSync: false });
    assert.deepEqual([rec.recovered, getLiveState().phase, getLiveState().exceptions.some((e) => e.kind === "captcha")], [true, "idle", false]);
  });
});

test("32. [v0.4.1 Zero-Click Address Sync, Auto Switch Fix & Stale Exception Pruning]", async () => {
  const syncedUsers: string[] = []; let autoMergeFixed = false;
  await withCloudMap({
    "admin.getCopilotStateSnapshot": mkEmptySnapshot({ addressTodos: [{ userId: "usr_w_new_1", weaverNo: "ZJ26888", doudianShopId: "D1", doudianAddressAlias: "D1-ZJ26888-周阿姨", doudianAddrSyncState: "pending_sync", smartFillLine: "D1-ZJ26888-周阿姨 13800001111 浙江省杭州市西湖区文三路88号" }] }),
    "admin.syncWeaverDoudianAddress": (p) => (syncedUsers.push(p.userId), {}),
  }, async () => {
    installMockChromeEnv({
      storage: mkAuthedStorage({ autopilotMode: "full_auto", enableAutoGuardFix: true }), reset: true,
      tabCmds: {
        P0_SCRAPE_ONLINE_POST_PENDING: () => ({ rows: [], warnings: [], completeness: mkComplete() }),
        P1_SCRAPE_ADDRESS_BOOK: () => ({ rows: [mkAddrRow({ rowKey: "rk_888", first5ColsText: "D1-ZJ26888-周阿姨 | 浙江省杭州市西湖区", fullRowText: "D1-ZJ26888-周阿姨 138****1111 浙江省杭州市西湖区", weaverNo: "ZJ26888", isRemoteNoRecord: false })] }),
        P1_SCRAPE_GOODS_STOCK: () => ({ rows: [] }),
        P1_AUDIT_SHOP_SWITCHES: () => ({ autoMergeVisible: true, autoMergeEnabled: !autoMergeFixed, shipOriginText: "系统计算发货地", autoShipVisible: true, autoShipEnabled: autoMergeFixed, defaultReturnAddressText: "默认退货地址 无限天真售后仓" }),
        P1_AUTO_FIX_SHOP_SWITCHES: () => ((autoMergeFixed = true), { fixed: ["合并寄件设置(已关)", "自动发货设置(已开)"] }),
      },
    });
    await upsertException({ id: "freight_over_limit:usr_stale_weaver", kind: "freight_over_limit", severity: "warn", title: "旧超运费", detail: "已发出", weaverId: "usr_stale_weaver" }, false);
    assert.deepEqual([(await runAutoOrderSync()).ok, syncedUsers, getLiveState().exceptions.some((e) => e.id === "addr_todo:usr_w_new_1" || e.id === "freight_over_limit:usr_stale_weaver")], [true, ["usr_w_new_1"], false]);
    const aRes = await runAutoAudit();
    assert.deepEqual([aRes.ok, autoMergeFixed, aRes.violations], [true, true, 0]);
  });
});

test("33. [v0.4.2 Live Walkthrough Fixes] Auto-open Doudian tab, zero worker-tab leak, legacy migration & endpoint state isolation", async () => {
  const runOpen = async (initialTabs: Array<{ id: number; url: string; active: boolean }>) => {
    const { tabMap } = installMockChromeEnv({ storage: {}, initialTabs, reset: true });
    return { res: await ensureDoudianOpenOnSidepanelOpen(), tabMap };
  };
  const a = await runOpen([{ id: 1, url: DOUDIAN_PAGE_URLS.address_list, active: true }]);
  assert.deepEqual([a.res.action, a.tabMap.size], ["already_on_doudian", 1]);
  const b = await runOpen([{ id: 1, url: "https://www.google.com/", active: true }, { id: 2, url: DOUDIAN_PAGE_URLS.goods_list, active: false }, { id: 3, url: DOUDIAN_PAGE_URLS.online_post, active: false }]);
  assert.deepEqual([b.res.action, b.res.tabId, b.tabMap.get(3)!.active, b.tabMap.size], ["activated_existing", 3, true, 3]);
  const c = await runOpen([{ id: 1, url: "chrome://newtab/", active: true }]);
  assert.deepEqual([c.res.action, c.tabMap.get(1)!.url, c.tabMap.size], ["reused_blank_tab", DOUDIAN_PAGE_URLS.online_post, 1]);
  const d = await runOpen([{ id: 1, url: "https://example.com/docs", active: true }]);
  assert.deepEqual([d.res.action, d.tabMap.size, d.tabMap.get(d.res.tabId!)!.url, d.tabMap.get(d.res.tabId!)!.active], ["created_tab", 2, DOUDIAN_PAGE_URLS.online_post, true]);

  await withCloudMap({
    "admin.getCopilotStateSnapshot": mkEmptySnapshot({ knownActiveExternalOrderIds: ["6941000000000000801"], flagSyncTasks: [{ packageId: "pkg_1", externalOrderIds: ["6941000000000000802"], flagColor: "yellow" }], addressTodos: [{ userId: "usr_addr_1", weaverNo: "ZJ26111", doudianShopId: "D1", doudianAddressAlias: "D1-ZJ26111-林某", doudianAddrSyncState: "pending_sync", smartFillLine: "D1-ZJ26111-林某 13800001111 浙江省杭州市西湖区测试路1号" }] }),
    "admin.previewDouyinCsv": { valid: true, blockingErrors: [] },
  }, async () => {
    const { tabMap } = installMockChromeEnv({
      storage: mkAuthedStorage(), multiTab: true, reset: true,
      tabCmds: {
        P0_SCRAPE_ONLINE_POST_PENDING: () => ({ rows: [], warnings: [], completeness: mkComplete() }), P0_SCRAPE_SHIPPED_WAYBILLS: () => ({ rows: [] }),
        P0_QUERY_AFTERSALES_BY_ORDERS: () => ({ queried: true, rows: [{ externalOrderId: "6941000000000000801", refundStatus: "refunded", rawStatusText: "退款成功" }], completeness: mkComplete({ explicitEmptyStateVisible: false }) }),
        P1_APPLY_INTERNAL_FLAGS: () => ({ applied: true, count: 1 }), P1_SCRAPE_ADDRESS_BOOK: () => ({ rows: [] }),
      },
    });
    assert.deepEqual([(await runAutoOrderSync()).ok, (await runAutoOrderSync()).ok, tabMap.size, getLiveState().workerTabId], [true, true, 2, 201]);
  }, { ok: true, data: { createdPackages: 0, cancelledPreMake: 1, updatedCount: 1 } });

  installMockChromeEnv({
    storage: {
      [SETTINGS_KEY]: { endpointUrl: "http://127.0.0.1:3880/wxtz-api", adminToken: "old.local.jwt", deviceId: "dev_11112222", refreshToken: "wxtzrt_old_local_token_123456", orderSyncIntervalMin: 30 },
      [AUTOPILOT_STATE_KEY]: { exceptions: [{ id: "dispatch_blocked:seed", kind: "dispatch_blocked", severity: "warn", title: "种子异常", detail: "旧", createdAt: 1 }], liveRefundedOrderIds: ["6941000000000000999"], recentLogs: [{ ts: 1, level: "info", layer: "L0", text: "旧日志" }] },
    },
    reset: true,
  });
  await saveDailyProgress({ ordersSyncedCount: 7, parcelsAt: Date.now() });
  const mig = await loadSettings(), sw = await saveSettings({ endpointUrl: "https://gengduomi-d2gx44r3jda1fb1c4-1440904924.ap-shanghai.app.tcloudbase.com/wxtz-api" }), fd = await loadDailyProgress();
  assert.deepEqual([mig.orderSyncIntervalMin, mig.settingsSchemaVersion, sw.adminToken, sw.refreshToken, getLiveState().exceptions, getLiveState().liveRefundedOrderIds, getLiveState().recentLogs, fd.ordersSyncedCount, fd.parcelsAt], [3, 2, "", "", [], [], [], 0, undefined]);

  assert.deepEqual([
    formatEndpointShortLabel("http://127.0.0.1:3880/wxtz-api"), formatEndpointShortLabel("https://gengduomi-d2gx44r3jda1fb1c4-1440904924.ap-shanghai.app.tcloudbase.com/wxtz-api"),
    stripInternalErrorPrefix("AUTH_EXPIRED: 请先登录后台"), stripInternalErrorPrefix("[NOT_FOUND] 接口不存在"),
    formatNextScheduleLabel("15:30", "09:30", Date.parse("2026-12-07T08:00:00+08:00")), formatNextScheduleLabel("15:30", "09:30", Date.parse("2026-12-07T11:00:00+08:00")), formatNextScheduleLabel("15:30", "09:30", Date.parse("2026-12-07T17:15:00+08:00")),
  ], ["本机联调后台", "正式云端后台", "请先登录后台", "接口不存在", "下次早盘 今日 09:30", "下次发件 今日 15:30", "下次定时 明日 09:30"]);
  for (const [u, ok] of [["https://gengduomi-d2gx44r3jda1fb1c4-1440904924.tcloudbaseapp.com/admin/index.html", true], ["http://127.0.0.1:3880/", true], ["https://fxg.jinritemai.com/ffa/morder/logistics/online-post", false], ["https://evil.example.com/admin", false]] as const) assert.equal(isAllowedAdminBridgeTabUrl(u), ok);
  await withMockFetch(() => jsonResp({ ok: false, code: "NOT_FOUND", message: "Unknown cloud action: admin.refreshSession" }, 404), async () => {
    await assert.rejects(() => invokeWxtzApi("https://api.example.com/wxtz-api", "", "admin.refreshSession", {}), /云端后台版本过旧.*重新部署 wxtz-api/);
  });
  const manifest = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "manifest.json"), "utf8"));
  assert.ok(manifest.version === "0.4.8" && manifest.permissions.includes("clipboardRead") && manifest.content_scripts.some((x: { js: string[] }) => x.js.includes("adminBridge.js")));
  for (const [opt, code, exp] of [["猫三的小花园 13800138000 浙江省杭州市富阳区", "猫三的小花园", true], ["猫三的小花园分店 13800138000 浙江省杭州市", "猫三的小花园", false], ["熊妈妈 13800138000 浙江省杭州市", "熊妈", false], ["D1-ZJ261080-张某 13800001111", "ZJ26108", false], ["D1-ZJ26108-林织巧 13800001111", "ZJ26108", true]] as const) assert.equal(matchesWeaverAddressOption(opt, code), exp);
  const ag = evaluateFourDispatchGates(mkGateInput({ weaverNo: "猫三的小花园", matchedAddressOptions: ["猫三的小花园 13800138000 浙江省杭州市富阳区"], selectedAddressText: "猫三的小花园 13800138000 浙江省杭州市富阳区" }));
  assert.deepEqual([ag.allGreen, ag.gates[1]!.passed], [true, true]);
});

test("34. [v0.4.5-0.4.8 Live Shipping E2E Fixes] 取消寄件 button guard, 5-digit hotline, cold-start lock heal, CloudBase adminToken body & tab timeout", async () => {
  const activeRow = "79215305698271 中通快递(常用) | 待揽收 快递员：王真, 18827148355 网点电话: 95311 物流商专线: 95311 | 1.00 kg | 熊* 浙江省杭州市临安区 | 6932132669549019084 | 打印面单 取消寄件";
  assert.deepEqual([isCancelledShippedWaybillText(activeRow), isCancelledShippedWaybillText("321510017570620 韵达快递 | 商家取消 取消原因：不想寄 | 6932132695728619468"), isCancelledShippedWaybillText("321510017570620 韵达快递 | 已取消寄件 | 6932132695728619468")], [false, true, true]);
  const meta = extractCourierMetaFromShippedRowText(activeRow);
  assert.deepEqual([meta.courierName, meta.courierPhone, meta.stationPhone], ["王真", "18827148355", "95311"]);
  let [auth, body]: [string, any] = ["", null];
  await withMockFetch((_u, req, init) => ((auth = String(init?.headers?.Authorization ?? "")), (body = req), jsonResp({ ok: true, data: { groups: [] } })), async () => {
    await invokeWxtzApi("https://api.example.com/wxtz-api", "tok_v2_test", "admin.listDoudianDispatchQueue", { doudianShopId: "D1" });
    assert.deepEqual([auth, body.adminToken], ["Bearer tok_v2_test", "tok_v2_test"]);
  });
  installMockChromeEnv({ storage: { [AUTOPILOT_STATE_KEY]: { swVersion: "0.4.8", running: true, phase: "sync_orders", currentTaskText: "正在「在线寄件」单页执行差值对账…", leaseUntilMs: Date.now() + 80_000, waveTotalWeavers: 0, waveCompletedWeavers: 0, waveSkippedWeavers: 0, consecutiveFailures: 0, pendingConfirm: null, exceptions: [], recentLogs: [], liveRefundedOrderIds: [] } }, reset: true });
  const h = await ensureHydrated();
  assert.deepEqual([h.running, h.phase, h.leaseUntilMs], [false, "idle", undefined]);
  const prevSend = (globalThis as any).chrome.tabs.sendMessage;
  (globalThis as any).chrome.tabs.sendMessage = () => new Promise(() => {});
  try { await assert.rejects(() => sendTabCommandToId(101, { type: "COPILOT_PING" }, 40), /页面指令超时/); } finally { (globalThis as any).chrome.tabs.sendMessage = prevSend; }
  const opSrc = fs.readFileSync(path.join(PKG_DIR, "src/content/onlinePost.ts"), "utf8"), dpSrc = fs.readFileSync(path.join(PKG_DIR, "src/content/domPrimitives.ts"), "utf8"), cpSrc = fs.readFileSync(path.join(PKG_DIR, "src/sidepanel/renderCockpit.ts"), "utf8");
  assert.match(opSrc, /SENDER_ADDR_ROW_RE/); assert.match(opSrc, /colAction\s*>=\s*0/); assert.match(dpSrc, /collectScrollableTableContainers/); assert.match(cpSrc, /activeGroups\.length/);
});

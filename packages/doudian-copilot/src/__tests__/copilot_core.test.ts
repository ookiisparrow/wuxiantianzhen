import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  aggregateScrapedBills,
  buildNextActionGuide,
  categorizeAftersaleCards,
  classifyPageUrl,
  deduplicateScrapedLogistics,
  diffStockWaterlines,
  evaluateAddressDeleteLocks,
  evaluateAftersaleGuard,
  evaluateFourDispatchGates,
  evaluateShopSafetySwitches,
  extractMaskedBuyerNameFromOrderRowText,
  extractOrderIdsFromText,
  extractSkuCodeFromOrderRowText,
  extractWeaverShortCode,
  formatCstHm,
  getCstDateKey,
  parseCstDateTimeMs,
  parseYuanTextToFen,
  validateNewAddressForm,
} from "../core/extractors.ts";
import { DOUDIAN_PAGE_URLS } from "../core/types.ts";
import {
  computeHumanPaceDelayMs,
  decideDispatchRecovery,
  redactSensitiveText,
  shouldContinuePagination,
  shouldTripCircuitBreaker,
  validateDoubleSnapshotEqual,
  verifyPageCompletenessForZeroRefund,
} from "../core/autonomy.ts";
import { InMemoryDb, createCloudMainHandler, createMockExternalPorts, dispatchCloudAction, signAdminJwt } from "@wxtz/cloud";
import { COLLECTIONS, asFen, type OrderPackageDoc, type UserDoc } from "@wxtz/shared";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const PKG_DIR = path.join(ROOT, "packages/doudian-copilot");

test("1. URL classifier, concatenated 19-digit orderId extractor & 7-char province short-code parser", () => {
  assert.equal(classifyPageUrl("https://fxg.jinritemai.com/ffa/morder/logistics/online-post"), "online_post");
  assert.equal(classifyPageUrl("https://fxg.jinritemai.com/ffa/logistics/parcelCenter"), "parcel_center");
  assert.equal(classifyPageUrl("https://fxg.jinritemai.com/ffa/morder/order/list"), "order_list");
  assert.equal(classifyPageUrl("https://fxg.jinritemai.com/ffa/merchant-aftersale-workbench/aftersale/list"), "aftersale_list");
  assert.equal(classifyPageUrl("https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping"), "shipping_bill");
  assert.equal(classifyPageUrl("https://fxg.jinritemai.com/ffa/morder/logistics/address-list"), "address_list");
  assert.equal(classifyPageUrl("https://fxg.jinritemai.com/ffa/logistics-service/online-express/price-inquiry"), "price_inquiry");
  assert.equal(classifyPageUrl("https://fxg.jinritemai.com/ffa/g/list"), "goods_list");
  assert.equal(classifyPageUrl("https://im.jinritemai.com/pc_seller_v2/main/workspace"), "unsupported");
  assert.equal(classifyPageUrl("https://mybank.icbc.com.cn/icbc/perbank/index.jsp"), "unsupported");

  // 2026-12-06 probe: `已寄件` concatenates 19-digit orderId directly with masked buyer nickname
  const ids = extractOrderIdsFromText("订单号6941234567890123456周* | 另一单6941234567890123457沈** | 运单770359917742954");
  assert.deepEqual(ids, ["6941234567890123456", "6941234567890123457"]);

  assert.equal(extractWeaverShortCode("D1-ZJ26108-林织巧"), "ZJ26108");
  assert.equal(extractWeaverShortCode("D1-WV-JZH-001-林织巧"), "WV-JZH-001");
  assert.equal(parseYuanTextToFen("¥3.14"), 314);
  assert.equal(parseYuanTextToFen("-0.50元"), -50);
  assert.equal(parseCstDateTimeMs("2026-12-06 16:30:00"), Date.parse("2026-12-06T16:30:00+08:00"));
});

test("2. P0-1 Four-Gate Hard Assertion Engine blocks every single mismatch and turns allGreen only when all 4 pass", () => {
  const green = evaluateFourDispatchGates({
    targetOrderIds: ["6941000000000000001", "6941000000000000002"],
    selectedOrderIds: ["6941000000000000002", "6941000000000000001"],
    weaverNo: "ZJ26108",
    matchedAddressOptions: ["D1-ZJ26108-林织巧 138****1111 浙江省杭州市西湖区"],
    selectedCarrierText: "中通快递",
    primaryCarrier: "中通快递",
    fallbackCarrier: "韵达快递",
    estimatedFreightFen: 283,
    maxFreightFen: 600,
    blockingAlerts: [],
  });
  assert.equal(green.allGreen, true);
  assert.equal(green.gates.every((g) => g.passed), true);

  // Duplicate address match (`options.length === 2`) MUST block Gate 2
  const dupAddr = evaluateFourDispatchGates({
    targetOrderIds: ["6941000000000000001"],
    selectedOrderIds: ["6941000000000000001"],
    weaverNo: "ZJ26108",
    matchedAddressOptions: ["D1-ZJ26108-林织巧", "D1-ZJ26108-林织巧(旧)"],
    selectedCarrierText: "中通快递",
    primaryCarrier: "中通快递",
    fallbackCarrier: "韵达快递",
    estimatedFreightFen: 310,
    maxFreightFen: 600,
    blockingAlerts: [],
  });
  assert.equal(dupAddr.allGreen, false);
  assert.equal(dupAddr.gates[1]!.passed, false);

  // Unapproved carrier + over-ceiling freight + captcha modal MUST block Gates 3 & 4
  const badCarrierAndAlert = evaluateFourDispatchGates({
    targetOrderIds: ["6941000000000000001"],
    selectedOrderIds: ["6941000000000000001", "6941000000000000099"],
    weaverNo: "ZJ26108",
    matchedAddressOptions: ["D1-ZJ26108-林织巧"],
    selectedCarrierText: "顺丰速运",
    primaryCarrier: "中通快递",
    fallbackCarrier: "韵达快递",
    estimatedFreightFen: 1200,
    maxFreightFen: 600,
    blockingAlerts: ["检测到滑块安全验证"],
  });
  assert.equal(badCarrierAndAlert.allGreen, false);
  assert.equal(badCarrierAndAlert.gates[0]!.passed, false);
  assert.equal(badCarrierAndAlert.gates[2]!.passed, false);
  assert.equal(badCarrierAndAlert.gates[3]!.passed, false);
});

test("3. P0-2 / P0-3 / P1-4 deduplicateScrapedLogistics & aggregateScrapedBills enforce strict 揽件时间 and dual-row bill sum", () => {
  const deduped = deduplicateScrapedLogistics([
    {
      trackingNo: "JT2221925614293",
      externalOrderIds: ["6941000000000000001"],
      carrierLabel: "极兔速递",
      statusText: "已发货",
      // Empty pickedUpAtText -> MUST remain undefined (`pickup_scheduled`, never `shipped`)
    },
    {
      trackingNo: "770359917742954",
      externalOrderIds: ["6941000000000000002"],
      carrierLabel: "申通快递",
      pickedUpAtText: "2026-12-06 16:30:00",
      anomalyTypes: ["即将发运超时"],
    },
    {
      trackingNo: "770359917742954",
      externalOrderIds: ["6941000000000000002"],
      carrierLabel: "申通快递",
      pickedUpAtText: "2026-12-06 16:30:00",
      anomalyTypes: ["揽收超时"],
    },
  ]);
  assert.equal(deduped.mergedDuplicatesCount, 1);
  assert.equal(deduped.rows.length, 2);
  assert.equal(deduped.rows[0]!.pickedUpAtMs, undefined);
  assert.deepEqual(deduped.rows[1]!.anomalyTypes, ["即将发运超时", "揽收超时"]);
  assert.ok(deduped.rows[1]!.pickedUpAtMs! > 0);

  const bills = aggregateScrapedBills([
    { trackingNo: "JT2221925614293", amountFen: 180, feeType: "配送费（预扣）" },
    { trackingNo: "JT2221925614293", amountFen: 100, feeType: "配送费" },
  ]);
  assert.deepEqual(bills.errors, []);
  assert.deepEqual(bills.bills, [{ trackingNo: "JT2221925614293", totalCostFen: 280, lineCount: 2 }]);
});

test("4. P1-2 / P1-3 / P1-5 pure guards: after-sale red alert, 4-switch audit, 3-lock delete guard", () => {
  // P1-2
  const card = {
    found: true,
    externalOrderId: "6941000000000000001",
    packageId: "pkg_001",
    packageStatus: "making",
    weaverNo: "ZJ26108",
    startedMakingAt: Date.parse("2026-12-06T09:00:00+08:00"),
    isMakingOrPast: true,
    skuSummary: "天真宝宝·sasa 挂件 ×1",
    bagQrCode: "BAG-081",
  };
  const guard = evaluateAftersaleGuard(card);
  assert.equal(guard.severity, "danger");
  assert.match(guard.headline, /已开工/);

  // P1-3: Shop 4-switch audit catches `小花园里` real default hazards (`自动合并=开` + `单一发货地` + weaver default return)
  const audit = evaluateShopSafetySwitches({
    autoMergeVisible: true,
    autoMergeEnabled: true,
    shipOriginText: "单一发货地",
    autoShipVisible: true,
    autoShipEnabled: false,
    defaultReturnAddressText: "默认退货地址 D1-ZJ26108-林织巧",
  });
  assert.equal(audit.hasViolation, true);
  assert.equal(audit.items.filter((i) => i.status === "violation").length, 4);

  const diffs = diffStockWaterlines(
    { "TZ-SASA-01": { readyStock: 2, craftCapacity: 8, totalSafeQty: 10 } },
    [{ skuCode: "TZ-SASA-01", title: "sasa 挂件", shelfStock: 25 }],
  );
  assert.equal(diffs[0]!.oversellRisk, true);

  // P1-5: New address form guard rejects non-empty aftersaleRemark & short detail
  const badAddr = validateNewAddressForm({
    alias: "D1-ZJ26108-林织巧",
    contactPhone: "13800001111",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "西湖",
    aftersaleRemark: "ZJ26108 织女",
  });
  assert.equal(badAddr.valid, false);
  assert.ok(badAddr.errors.some((e) => e.includes("售后备注")));

  // P1-5: 3-Lock Delete Guard catches Lock 2 `/默认/` EVEN WHEN Doudian still renders a `删除` button!
  const defaultRowBlock = evaluateAddressDeleteLocks({
    targetWeaverNo: "ZJ26108",
    inFlightPackageCount: 0,
    rows: [
      {
        rowKey: "121515387",
        first5ColsText: "D1-ZJ26108-林织巧 | 默认发货地址 | 默认退货地址 | 浙江省杭州市",
        fullRowText: "D1-ZJ26108-林织巧 默认退货地址 删除",
        weaverNo: "ZJ26108",
        isDefaultAddress: true,
        isRemoteNoRecord: false,
        hasDeleteButton: true,
      },
      {
        rowKey: "123993545",
        first5ColsText: "D1-HB26109-张芳 | 湖北省荆州市 | 偏远无记录",
        fullRowText: "D1-HB26109-张芳 偏远无记录",
        weaverNo: "HB26109",
        isDefaultAddress: false,
        isRemoteNoRecord: true,
        hasDeleteButton: true,
      },
    ],
  });
  assert.equal(defaultRowBlock.safeToDelete, false);
  assert.equal(defaultRowBlock.locks[1]!.passed, false);
  assert.equal(defaultRowBlock.remoteNoRecordRows.length, 1);

  const safeDelete = evaluateAddressDeleteLocks({
    targetWeaverNo: "HB26109",
    inFlightPackageCount: 0,
    rows: [
      {
        rowKey: "123993545",
        first5ColsText: "D1-HB26109-张芳 | 湖北省荆州市 | 偏远无记录",
        fullRowText: "D1-HB26109-张芳 偏远无记录",
        weaverNo: "HB26109",
        isDefaultAddress: false,
        isRemoteNoRecord: true,
        hasDeleteButton: true,
      },
    ],
  });
  assert.equal(safeDelete.safeToDelete, true);
  assert.equal(safeDelete.targetRowKey, "123993545");
});

test("5. Build artifact, manifest security boundaries & double-snapshot submit invariants", async () => {
  const { buildCopilotExtension } = await import("../../../../scripts/build-copilot.mjs");
  const buildRes = buildCopilotExtension();
  assert.equal(buildRes.ok, true);
  assert.equal(buildRes.manifestVersion, 3);
  assert.ok(buildRes.jsFilesChecked >= 7);

  const manifest = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "manifest.json"), "utf8"));
  const csMatches: string[] = manifest.content_scripts.flatMap((c: any) => c.matches);
  assert.deepEqual(csMatches, ["https://fxg.jinritemai.com/*"]);
  assert.ok(manifest.permissions.includes("alarms"));
  assert.ok(manifest.permissions.includes("notifications"));
  const permsJson = JSON.stringify(manifest);
  assert.doesNotMatch(permsJson, /im\.jinritemai\.com|icbc|cmbchina|alipay|bank|955\d\d/i);

  // Destructive/financial/auth buttons MUST NEVER be auto-clicked; guarded dispatch submit MUST run double-snapshot verification
  const bridgeSrc = fs.readFileSync(path.join(PKG_DIR, "src/content/domBridge.ts"), "utf8");
  assert.doesNotMatch(bridgeSrc, /确定删除|同意退款|获取验证码/);
  assert.match(bridgeSrc, /async function handleVerifyAndSubmitDispatch[\s\S]*validateDoubleSnapshotEqual\(snap1,\s*snap2\)/);
});

test("6. Cloud router alignment: admin.reportDoudianAnomalies idempotency & chrome-extension CORS preflight", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const secret = "test-copilot-jwt-secret-min-32-chars-ok";
  const now = Date.parse("2026-12-06T12:00:00+08:00");
  const adminToken = signAdminJwt({ sub: "usr_admin", role: "admin", exp: now + 3_600_000 }, secret);

  const pkg: OrderPackageDoc = {
    _id: "pkg_anom_01",
    channel: "douyin_online",
    poolTarget: "live",
    orderIds: ["ord_anom_01"],
    externalOrderIds: ["6941000000000000088"],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [
      {
        skuCode: "TZ-SASA-01",
        qty: 1,
        standardMin: 90,
        yarnBomSnapshot: [],
        materialCostFen: asFen(200),
        craftFeeFen: asFen(2800),
        yarnPoolAccrualFen: asFen(400),
        weaverShipShareFen: asFen(300),
        saleType: "made_to_order",
      },
    ],
    totalMin: 90,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "required",
    status: "ready_to_ship",
    assignedWeaverId: "usr_w_01",
    dispatchableAt: now,
    version: 1,
    updatedAt: now,
  };
  await db.insert(COLLECTIONS.ORDER_PACKAGES, pkg);
  await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
    _id: "douyin_online:6941000000000000088",
    orderId: "ord_anom_01",
    packageId: "pkg_anom_01",
    createdAt: now,
  });

  const ctx = { db, ports, invocationSource: "http_gateway" as const, adminJwtSecret: secret, adminToken, nowUtcMs: now };
  const first = await dispatchCloudAction(ctx, "admin.reportDoudianAnomalies", {
    items: [
      {
        externalOrderId: "6941000000000000088",
        trackingNo: "JT888000111222",
        carrierCode: "jtexpress",
        anomalyTypes: ["即将揽收超时", "揽收超时"],
        anomalyDesc: "网点滞留",
      },
    ],
  });
  assert.equal(first.ok, true);
  assert.equal((first as any).data.ticketsCreated, 1);

  // Re-submitting same anomaly trackingNo MUST NOT create duplicate open ticket
  const second = await dispatchCloudAction(ctx, "admin.reportDoudianAnomalies", {
    items: [
      {
        externalOrderId: "6941000000000000088",
        trackingNo: "JT888000111222",
        carrierCode: "jtexpress",
        anomalyTypes: ["揽收超时"],
      },
    ],
  });
  assert.equal(second.ok, true);
  assert.equal((second as any).data.ticketsCreated, 0);
  assert.equal((second as any).data.ticketsSkippedExisting, 1);

  // Verify CloudBase HTTP Gateway OPTIONS returns 204 without emitting duplicate ACAO header
  const handler = createCloudMainHandler({
    wxCloud: {
      DYNAMIC_CURRENT_ENV: "test-env",
      init() {},
      database() {
        return {
          collection() {
            throw new Error("not used in OPTIONS preflight");
          },
          startTransaction: async () => {
            throw new Error("not used");
          },
          command: { in: (v: unknown) => v, gte: (v: unknown) => v, lte: (v: unknown) => v, gt: (v: unknown) => v, lt: (v: unknown) => v },
        } as any;
      },
      getWXContext() {
        return {};
      },
    },
    ports,
    adminJwtSecret: secret,
  });
  const extOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
  const optRes = await handler({
    httpMethod: "OPTIONS",
    path: "/wxtz-api",
    headers: { Origin: extOrigin },
  });
  assert.equal(optRes.statusCode, 204);
  assert.equal(optRes.headers["Access-Control-Allow-Origin"], undefined);

  // Verify admin.listDoudianDispatchQueue exposes structured address for P1-5 modal autofill
  await db.insert(COLLECTIONS.USERS, {
    _id: "usr_w_todo_01",
    phone: "13800009999",
    roles: ["weaver"],
    verifyLevel: "phone",
    pool: "live",
    weaverNo: "ZJ26108",
    realName: "林织巧",
    doudianShopId: "D1",
    doudianAddrSyncState: "pending_sync",
    doudianAddressAlias: "D1-ZJ26108-林织巧",
    funnelStage: "approved",
    acceptingOrders: true,
    dailyCapacityMin: 240,
    creditScore: 100,
    tags: [],
    acceptsTrial: false,
    restDays: [],
    stockQuota: {},
    speedFactor: 1,
    consecutiveTimeouts: 0,
    createdAt: now,
    updatedAt: now,
  } as UserDoc);
  await db.insert(COLLECTIONS.ADDRESSES, {
    _id: "addr_todo_01",
    ownerUserId: "usr_w_todo_01",
    type: "weaver_send",
    contactName: "林织巧",
    contactPhone: "13800009999",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "文三路 88 号 2 栋 301",
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  });
  const qRes = await dispatchCloudAction(ctx, "admin.listDoudianDispatchQueue", { doudianShopId: "D1" });
  assert.equal(qRes.ok, true);
  const todo = (qRes as any).data.addressTodos.find((t: any) => t.weaverNo === "ZJ26108");
  assert.ok(todo?.address);
  assert.equal(todo.address.contactPhone, "13800009999");
  assert.equal(todo.address.detail, "文三路 88 号 2 栋 301");
});

test("7. Foolproof UX helpers: strict fxg URL allowlist, CST daily guide priority, batch after-sale bucketing & plain-Chinese UI", () => {
  // Every auto-navigation URL MUST be strictly under https://fxg.jinritemai.com/ and round-trip with classifyPageUrl
  for (const [kind, url] of Object.entries(DOUDIAN_PAGE_URLS)) {
    assert.ok(url.startsWith("https://fxg.jinritemai.com/"), `Unexpected host for ${kind}: ${url}`);
    assert.equal(classifyPageUrl(url), kind);
  }

  // CST midnight boundary check (2026-12-06T16:30Z = 2026-12-07 00:30 CST)
  const ts = Date.parse("2026-12-06T16:30:00Z");
  assert.equal(getCstDateKey(ts), "2026-12-07");
  assert.equal(formatCstHm(ts), "00:30");

  // Priority ladder for "今日任务" Hero Guide
  const emptyDaily = {
    dateKey: "2026-12-06",
    shippedWeaverIds: [],
    ordersSyncedCount: 0,
    refundsBlockedCount: 0,
    shippedWaybillCount: 0,
  };
  assert.equal(
    buildNextActionGuide({
      connected: false,
      pendingDispatchWeavers: 2,
      pendingDispatchPackages: 3,
      pendingAddressTodos: 1,
      progress: emptyDaily,
    }).actionId,
    "open_settings",
  );
  assert.equal(
    buildNextActionGuide({
      connected: true,
      pendingDispatchWeavers: 2,
      pendingDispatchPackages: 3,
      pendingAddressTodos: 1,
      progress: emptyDaily,
    }).actionId,
    "go_ship",
  );
  assert.equal(
    buildNextActionGuide({
      connected: true,
      pendingDispatchWeavers: 0,
      pendingDispatchPackages: 0,
      pendingAddressTodos: 1,
      progress: emptyDaily,
    }).actionId,
    "reconcile_parcels",
  );
  assert.equal(
    buildNextActionGuide({
      connected: true,
      pendingDispatchWeavers: 0,
      pendingDispatchPackages: 0,
      pendingAddressTodos: 1,
      progress: { ...emptyDaily, parcelsAt: ts },
    }).actionId,
    "sync_orders",
  );
  assert.equal(
    buildNextActionGuide({
      connected: true,
      pendingDispatchWeavers: 0,
      pendingDispatchPackages: 0,
      pendingAddressTodos: 1,
      progress: { ...emptyDaily, parcelsAt: ts, ordersSyncedAt: ts },
    }).actionId,
    "go_addresses",
  );
  assert.equal(
    buildNextActionGuide({
      connected: true,
      pendingDispatchWeavers: 0,
      pendingDispatchPackages: 0,
      pendingAddressTodos: 0,
      progress: { ...emptyDaily, parcelsAt: ts, ordersSyncedAt: ts },
    }).actionId,
    "all_done",
  );

  // Batch after-sale bucketing floats danger cards to top
  const buckets = categorizeAftersaleCards([
    { found: false, externalOrderId: "6941000000000000001" },
    { found: true, externalOrderId: "6941000000000000002", isMakingOrPast: false },
    { found: true, externalOrderId: "6941000000000000003", isMakingOrPast: true },
  ]);
  assert.equal(buckets.danger.length, 1);
  assert.equal(buckets.safe.length, 1);
  assert.equal(buckets.unmatched.length, 1);

  // Side-Panel UI stays free of developer jargon (`P0-1`, `Dry-Run`, `DOM`, `JWT`) in operator controls
  const html = fs.readFileSync(path.join(PKG_DIR, "src/sidepanel/sidepanel.html"), "utf8");
  assert.doesNotMatch(html, /Dry-Run|P0-1|P0-2|P0-3|P1-1|P1-2|DOM 直读|JWT/);
});

test("8. v0.3 Autopilot engine: Gate 5 no-refunded-orders lock, double-snapshot, fail-closed completeness, redaction & L0-L3 recovery", () => {
  // Gate 5 MUST hard-block whenever knownRefundedOrderIds or rowRefundedOrderIds overlaps target orders
  const blockedKnownRefund = evaluateFourDispatchGates({
    targetOrderIds: ["6941000000000000001", "6941000000000000002"],
    selectedOrderIds: ["6941000000000000001", "6941000000000000002"],
    weaverNo: "ZJ26108",
    matchedAddressOptions: ["D1-ZJ26108-林织巧 138****1111 浙江省杭州市西湖区"],
    selectedCarrierText: "中通快递",
    primaryCarrier: "中通快递",
    fallbackCarrier: "韵达快递",
    estimatedFreightFen: 290,
    maxFreightFen: 600,
    blockingAlerts: [],
    knownRefundedOrderIds: ["6941000000000000002"],
  });
  assert.equal(blockedKnownRefund.allGreen, false);
  assert.equal(blockedKnownRefund.gates[4]!.id, "no_refunded_orders");
  assert.equal(blockedKnownRefund.gates[4]!.passed, false);
  assert.deepEqual(blockedKnownRefund.refundedOrderIds, ["6941000000000000002"]);

  const blockedRowRefund = evaluateFourDispatchGates({
    targetOrderIds: ["6941000000000000001"],
    selectedOrderIds: ["6941000000000000001"],
    weaverNo: "ZJ26108",
    matchedAddressOptions: ["D1-ZJ26108-林织巧"],
    selectedCarrierText: "中通快递",
    primaryCarrier: "中通快递",
    fallbackCarrier: "韵达快递",
    estimatedFreightFen: 290,
    maxFreightFen: 600,
    blockingAlerts: [],
    rowRefundedOrderIds: ["6941000000000000001"],
  });
  assert.equal(blockedRowRefund.allGreen, false);
  assert.equal(blockedRowRefund.gates[4]!.passed, false);

  // Double-snapshot verification: passes only on two identical 5-gate green snapshots
  const greenSnap1 = evaluateFourDispatchGates({
    targetOrderIds: ["6941000000000000001"],
    selectedOrderIds: ["6941000000000000001"],
    weaverNo: "ZJ26108",
    matchedAddressOptions: ["D1-ZJ26108-林织巧"],
    selectedCarrierText: "中通快递",
    primaryCarrier: "中通快递",
    fallbackCarrier: "韵达快递",
    estimatedFreightFen: 290,
    maxFreightFen: 600,
    blockingAlerts: [],
  });
  const greenSnap2 = { ...greenSnap1 };
  assert.equal(validateDoubleSnapshotEqual(greenSnap1, greenSnap2).valid, true);
  assert.equal(
    validateDoubleSnapshotEqual(greenSnap1, { ...greenSnap2, estimatedFreightFen: 350 }).valid,
    false,
  );
  assert.equal(validateDoubleSnapshotEqual(greenSnap1, blockedKnownRefund).valid, false);

  // Fail-closed zero-refund completeness guard
  assert.equal(
    verifyPageCompletenessForZeroRefund(0, {
      tableHeaderPresent: false,
      explicitEmptyStateVisible: false,
      hasNextPageButton: false,
      blockingAlerts: [],
    }).canCommit,
    false,
  );
  assert.equal(
    verifyPageCompletenessForZeroRefund(0, {
      tableHeaderPresent: false,
      explicitEmptyStateVisible: true,
      hasNextPageButton: false,
      blockingAlerts: [],
    }).confirmZeroRefundsToday,
    true,
  );
  assert.equal(
    verifyPageCompletenessForZeroRefund(2, {
      tableHeaderPresent: true,
      explicitEmptyStateVisible: false,
      hasNextPageButton: false,
      blockingAlerts: ["滑块安全验证"],
    }).canCommit,
    false,
  );

  // Redaction strips 11-digit phones & JWTs before any external L1/L2 model or webhook call
  const clean = redactSensitiveText("联系 13812345678 令牌 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_abc123");
  assert.doesNotMatch(clean, /13812345678|eyJhbGci/);
  assert.match(clean, /138\*\*\*\*5678/);
  assert.match(clean, /\[REDACTED_JWT\]/);

  // L0 -> L1 -> L2 -> L3 escalation routing
  // 1) Refunded order hard-blocks without pausing wave
  const dRefund = decideDispatchRecovery({
    report: blockedKnownRefund,
    weaverAlias: "D1-ZJ26108-林织巧",
    primaryCarrier: "中通快递",
    fallbackCarrier: "韵达快递",
    maxFreightFen: 600,
    l1MinConfidence: 0.95,
  });
  assert.equal(dRefund.route, "escalate_l3");
  if (dRefund.route === "escalate_l3") {
    assert.equal(dRefund.kind, "refund_blocked");
    assert.equal(dRefund.pauseWave, false);
  }

  // 2) Captcha hard-pauses entire wave immediately (never handed to L1/L2 model)
  const dCaptcha = decideDispatchRecovery({
    report: { ...greenSnap1, allGreen: false, blockingAlerts: ["检测到滑块安全验证"] },
    weaverAlias: "D1-ZJ26108-林织巧",
    primaryCarrier: "中通快递",
    fallbackCarrier: "韵达快递",
    maxFreightFen: 600,
    l1MinConfidence: 0.95,
    modelProposal: { action: "close_benign_popup", buttonText: "关闭", confidence: 0.99, reason: "try" },
  });
  assert.equal(dCaptcha.route, "escalate_l3");
  if (dCaptcha.route === "escalate_l3") {
    assert.equal(dCaptcha.kind, "captcha");
    assert.equal(dCaptcha.pauseWave, true);
  }

  // 3) High-confidence L1 allowlisted carrier switch retries into L0; unapproved carrier is rejected
  const overFreightReport = evaluateFourDispatchGates({
    targetOrderIds: ["6941000000000000001"],
    selectedOrderIds: ["6941000000000000001"],
    weaverNo: "ZJ26108",
    matchedAddressOptions: ["D1-ZJ26108-林织巧"],
    selectedCarrierText: "中通快递",
    primaryCarrier: "中通快递",
    fallbackCarrier: "韵达快递",
    estimatedFreightFen: 750,
    maxFreightFen: 600,
    blockingAlerts: [],
  });
  const dModelAllow = decideDispatchRecovery({
    report: overFreightReport,
    weaverAlias: "D1-ZJ26108-林织巧",
    primaryCarrier: "中通快递",
    fallbackCarrier: "韵达快递",
    maxFreightFen: 600,
    l1MinConfidence: 0.95,
    modelProposal: { action: "switch_carrier", carrierName: "韵达快递", confidence: 0.97, reason: "乡镇更便宜" },
  });
  assert.deepEqual(dModelAllow, { route: "retry_after_l0_action", action: "switch_carrier", value: "韵达快递" });

  const dModelReject = decideDispatchRecovery({
    report: overFreightReport,
    weaverAlias: "D1-ZJ26108-林织巧",
    primaryCarrier: "中通快递",
    fallbackCarrier: "韵达快递",
    maxFreightFen: 600,
    l1MinConfidence: 0.95,
    modelProposal: { action: "switch_carrier", carrierName: "顺丰速运", confidence: 0.99, reason: "unapproved" },
  });
  assert.equal(dModelReject.route, "escalate_l3");
  if (dModelReject.route === "escalate_l3") {
    assert.equal(dModelReject.kind, "freight_over_limit");
    assert.equal(dModelReject.suggestedFreightFen, 750);
  }

  // Human pace delay bounds & circuit breaker threshold
  assert.equal(computeHumanPaceDelayMs(4000, 9000, () => 0), 4000);
  assert.equal(computeHumanPaceDelayMs(4000, 9000, () => 1), 9000);
  assert.equal(computeHumanPaceDelayMs(4000, 9000, () => 0.5), 6500);
  assert.equal(shouldTripCircuitBreaker(1, 2), false);
  assert.equal(shouldTripCircuitBreaker(2, 2), true);
});

test("9. v0.3.2 Auto pending-ship filter & bounded pagination: fail-closed truncation, lookback cutoff & loop termination", () => {
  // Normal multi-page progression continues until last page
  assert.deepEqual(
    shouldContinuePagination({
      pageIndex: 1,
      maxPages: 15,
      hasNextButton: true,
      blockingAlerts: [],
      nextPageChanged: true,
    }),
    { continueLoop: true, truncatedByMaxPages: false, stopReason: "continue" },
  );

  // Clean stop on final page (no next button)
  assert.deepEqual(
    shouldContinuePagination({
      pageIndex: 3,
      maxPages: 15,
      hasNextButton: false,
      blockingAlerts: [],
      nextPageChanged: true,
    }),
    { continueLoop: false, truncatedByMaxPages: false, stopReason: "no_next_page" },
  );

  // Clean stop when newest-first aftersale/parcel page reaches historical lookback cutoff
  assert.deepEqual(
    shouldContinuePagination({
      pageIndex: 2,
      maxPages: 15,
      hasNextButton: true,
      blockingAlerts: [],
      nextPageChanged: true,
      reachedLookbackCutoff: true,
    }),
    { continueLoop: false, truncatedByMaxPages: false, stopReason: "lookback_cutoff" },
  );

  // Immediate abort on captcha / blocking modal or unresponsive next button (zero infinite loops)
  assert.equal(
    shouldContinuePagination({
      pageIndex: 2,
      maxPages: 15,
      hasNextButton: true,
      blockingAlerts: ["检测到滑块安全验证"],
      nextPageChanged: true,
    }).stopReason,
    "blocking_alert",
  );
  assert.equal(
    shouldContinuePagination({
      pageIndex: 2,
      maxPages: 15,
      hasNextButton: true,
      blockingAlerts: [],
      nextPageChanged: false,
    }).stopReason,
    "page_unchanged",
  );

  // Hitting maxPages while still having unread recent pages MUST mark truncatedByMaxPages = true
  assert.deepEqual(
    shouldContinuePagination({
      pageIndex: 15,
      maxPages: 15,
      hasNextButton: true,
      blockingAlerts: [],
      nextPageChanged: true,
    }),
    { continueLoop: false, truncatedByMaxPages: true, stopReason: "max_pages_reached" },
  );

  // Fail-closed refund completeness MUST reject truncated aftersale pages EVEN WHEN scrapedRefundCount > 0
  const truncatedGuard = verifyPageCompletenessForZeroRefund(150, {
    tableHeaderPresent: true,
    explicitEmptyStateVisible: false,
    hasNextPageButton: true,
    blockingAlerts: [],
    pagesScraped: 15,
    truncatedByMaxPages: true,
  });
  assert.equal(truncatedGuard.canCommit, false);
  assert.match(truncatedGuard.blockReason ?? "", /翻页上限/);

  // Structural invariants: direct `?tab=stock_up` route, paired `child<orderId>` rows & bounded pagination
  assert.match(DOUDIAN_PAGE_URLS.order_list, /\?tab=stock_up$/);
  const bridgeSrc = fs.readFileSync(path.join(PKG_DIR, "src/content/domBridge.ts"), "utf8");
  assert.match(bridgeSrc, /async function switchOrderListFilterTab/);
  assert.match(bridgeSrc, /stock_up/);
  assert.match(bridgeSrc, /child\)\?\(\\d\{18,22\}\)/);
  assert.match(bridgeSrc, /measure-row/);
  assert.match(bridgeSrc, /async function collectAcrossPages/);
});

test("11. Real Doudian DOM parsing (bracket SKU fallback, compact buyer name, CloudBase host_permissions & two-step drawer)", () => {
  // Priority 1: explicit merchant SKU beats title tags
  assert.equal(
    extractSkuCodeFromOrderRowText("【钩织花】【004号】商家编码：TZ-SASA-01 默认x1"),
    "TZ-SASA-01",
  );
  // Priority 2: explicit bracketed SKU code
  assert.equal(extractSkuCodeFromOrderRowText("【钩织花】【TZ-PAPA-02】默认x1"), "TZ-PAPA-02");
  // Priority 3: real Doudian test orders (`【钩织花】【001号】`..`【005号】`)
  assert.equal(
    extractSkuCodeFromOrderRowText("【钩织花】【004号】默认x1商品单ID:6932138755838934988"),
    "SKU-004",
  );
  // Fail-closed: no merchant code and no bracketed code returns empty string
  assert.equal(extractSkuCodeFromOrderRowText("普通测试商品 默认x1"), "");

  // Compact buyer name directly following price (`¥1.00熊*，1**********`)
  assert.equal(
    extractMaskedBuyerNameFromOrderRowText("待发货¥1.00熊*，1**********浙江省杭州市临安区锦北街道"),
    "熊*",
  );
  assert.equal(
    extractMaskedBuyerNameFromOrderRowText("¥49.00周小*，138****6611江苏省苏州市"),
    "周小*",
  );

  // Manifest must permit CloudBase HTTP Gateway (*.app.tcloudbase.com)
  const manifest = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "manifest.json"), "utf8"));
  assert.ok(manifest.host_permissions.includes("https://*.app.tcloudbase.com/*"));

  // Two-step drawer invariants in domBridge.ts
  const bridgeSrc = fs.readFileSync(path.join(PKG_DIR, "src/content/domBridge.ts"), "utf8");
  assert.match(bridgeSrc, /function findOpenOnlinePostDrawer/);
  assert.match(bridgeSrc, /预估总报价/);
  assert.match(bridgeSrc, /expressCardActive/);
  assert.match(bridgeSrc, /寄件并发货\(\?:[\[\(（]/);

  // Regression guard: serviceWorker auto-sync MUST map scraped order rows to DouyinOrderCsvRow keys (`province`/`city`/`maskedName`/`maskedPhone`)
  const swSrc = fs.readFileSync(path.join(PKG_DIR, "src/background/serviceWorker.ts"), "utf8");
  assert.match(swSrc, /province:\s*r\.province/);
  assert.match(swSrc, /city:\s*r\.city/);
  assert.match(swSrc, /maskedName:\s*r\.maskedName/);
  assert.match(swSrc, /maskedPhone:\s*r\.maskedPhone/);
  assert.doesNotMatch(swSrc, /buyerProvince:\s*r\.province/);
});

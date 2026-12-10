import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  aggregateScrapedBills,
  classifyAftersaleStatusText,
  classifyPageUrl,
  computeStateDiffOrderSets,
  deduplicateScrapedLogistics,
  detectOrderRowRiskFlags,
  diffStockWaterlines,
  evaluateAddressDeleteLocks,
  evaluateAftersaleGuard,
  evaluateFourDispatchGates,
  evaluateShopSafetySwitches,
  extractActiveParcelAnomalies,
  extractAftersaleOrderIdsFromRowText,
  extractCarrierCutoffFromCardText,
  extractCourierMetaFromShippedRowText,
  extractDoudianOrderTags,
  extractMaskedBuyerNameFromOrderRowText,
  extractOrderIdsFromText,
  extractSkuCodeFromOrderRowText,
  extractWeaverShortCode,
  formatCstHm,
  getCstDateKey,
  isCancelledShippedWaybillText,
  matchesWeaverAddressOption,
  normalizeCarrierCode,
  normalizeProvinceName,
  parseCstDateTimeMs,
  parsePromisedShipDeadlineMs,
  parseYuanTextToFen,
  selectBestAllowedCarrierFromCards,
  validateNewAddressForm,
} from "../core/extractors.ts";
import {
  DEFAULT_COPILOT_SETTINGS,
  DOUDIAN_PAGE_URLS,
  type DoudianDispatchGroupItem,
  type ScrapedAddressRow,
} from "../core/types.ts";
import {
  computeHumanPaceDelayMs,
  decideDispatchRecovery,
  decodeJwtExpMs,
  encodePairingCode,
  formatEndpointShortLabel,
  formatNextScheduleLabel,
  isAllowedAdminBridgeTabUrl,
  isAllowedExternalEndpointUrl,
  isLocalhostEndpointUrl,
  isTokenExpiringSoon,
  parsePairingCode,
  redactSensitiveText,
  shouldContinuePagination,
  shouldTripCircuitBreaker,
  stripInternalErrorPrefix,
  validateDoubleSnapshotEqual,
  verifyPageCompletenessForZeroRefund,
} from "../core/autonomy.ts";
import {
  ALARM_DAILY_CLOCK,
  ALARM_ORDER_SYNC,
  AUTOPILOT_STATE_KEY,
  CONFIRM_WAIT_LEASE_TTL_MS,
  DAILY_PROGRESS_KEY,
  SETTINGS_KEY,
  canResumeFromResolvedException,
  decideScheduledDailyTask,
  ensureDoudianOpenOnSidepanelOpen,
  ensureDoudianPage,
  ensureHydrated,
  expireStaleAwaitingConfirmIfNeeded,
  getLiveState,
  handleAlarmEvent,
  invokeWxtzApi,
  isPendingConfirmExpired,
  loadDailyProgress,
  loadSettings,
  pauseAutopilot,
  persistAutopilotState,
  releaseWorkflowLock,
  resetStateStoreMemoryForTest,
  resolveExceptionState,
  saveDailyProgress,
  saveSettings,
  sendTabCommandToId,
  shouldBlockAlarmForPhase,
  syncAlarms,
  tryAcquireWorkflowLockSync,
  tryAutoConnectOrRefreshSession,
  tryAutoRecoverPausedState,
  upsertException,
} from "../background/runtime.ts";
import {
  filterAndQuarantineDispatchGroups,
  handleConfirmPendingDispatch,
  runDispatchWave,
} from "../background/workflows/dispatchWave.ts";
import { refreshLiveRefundsAndFlagMakingAlerts, runAutoAudit, runAutoOrderSync } from "../background/workflows/syncAndReconcile.ts";
import { buildContentPageFingerprint, getVisibleBlockingModals } from "../content/domPrimitives.ts";
import { mapDouyinRefundRows } from "../../../admin/src/douyinCsvParse.js";
import { InMemoryDb, createCloudMainHandler, createMockExternalPorts, dispatchCloudAction, signAdminJwt } from "@wxtz/cloud";
import { COLLECTIONS, asFen, type OrderPackageDoc, type UserDoc } from "@wxtz/shared";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const PKG_DIR = path.join(ROOT, "packages/doudian-copilot");

function readAllTsFilesRecursive(dir: string): Array<{ relPath: string; content: string }> {
  const out: Array<{ relPath: string; content: string }> = [];
  const walk = (cur: string) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name !== "__tests__") walk(full);
      } else if (ent.isFile() && ent.name.endsWith(".ts") && !ent.name.endsWith(".d.ts")) {
        out.push({ relPath: path.relative(PKG_DIR, full), content: fs.readFileSync(full, "utf8") });
      }
    }
  };
  walk(dir);
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

type GateInput = Parameters<typeof evaluateFourDispatchGates>[0];
function mkGateInput(overrides: Partial<GateInput> = {}): GateInput {
  return {
    targetOrderIds: ["6941000000000000001"],
    selectedOrderIds: ["6941000000000000001"],
    weaverNo: "ZJ26108",
    matchedAddressOptions: ["D1-ZJ26108-林织巧"],
    selectedAddressText: "D1-ZJ26108-林织巧",
    selectedCarrierText: "中通快递",
    primaryCarrier: "中通快递",
    fallbackCarrier: "韵达快递",
    estimatedFreightFen: 290,
    maxFreightFen: 600,
    blockingAlerts: [],
    ...overrides,
  };
}

function mkDispatchGroup(
  id: string,
  no: string,
  orderId: string,
  overrides: Partial<DoudianDispatchGroupItem> = {},
): DoudianDispatchGroupItem {
  return {
    weaverId: id,
    weaverNo: no,
    doudianShopId: "D1",
    doudianAddressAlias: `D1-${no}-测试织女`,
    doudianAddrSyncState: "synced",
    packageCount: 1,
    pickupScheduledCount: 0,
    unscheduledPackageCount: 1,
    riskLevel: "single",
    commaOrderIds: orderId,
    unscheduledCommaOrderIds: orderId,
    packages: [{ packageId: `pkg_${id}`, externalOrderIds: [orderId], skuSummary: "TZ-01x1", buyerCity: "杭州市" }],
    ...overrides,
  };
}

function mkAddrRow(overrides: Partial<ScrapedAddressRow> = {}): ScrapedAddressRow {
  return {
    rowKey: "123993545",
    first5ColsText: "D1-HB26109-张芳 | 湖北省荆州市 | 偏远无记录",
    fullRowText: "D1-HB26109-张芳 偏远无记录",
    weaverNo: "HB26109",
    isDefaultAddress: false,
    isRemoteNoRecord: true,
    hasDeleteButton: true,
    ...overrides,
  };
}

function mkCloudFixture() {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const secret = "test-copilot-jwt-secret-min-32-chars-ok";
  const now = Date.parse("2026-12-06T12:00:00+08:00");
  const adminToken = signAdminJwt({ sub: "usr_admin", role: "admin", exp: now + 3_600_000 }, secret);
  const ctx = { db, ports, invocationSource: "http_gateway" as const, adminJwtSecret: secret, adminToken, nowUtcMs: now };
  return { db, ports, secret, now, ctx };
}

function installMockChromeEnv(opts?: {
  storage?: Record<string, any>;
  alarms?: Map<string, { name: string; scheduledTime: number; periodInMinutes?: number }>;
  onTabCommand?: (tabId: number, cmd: any) => any;
  tabUrl?: string;
}) {
  const storage = opts?.storage ?? {};
  const alarms = opts?.alarms ?? new Map();
  const alarmOps: Array<{ op: "create" | "clear"; name: string; period?: number }> = [];
  const tabs: Record<number, { id: number; url: string; status: string; active: boolean }> = {
    101: { id: 101, url: opts?.tabUrl ?? DOUDIAN_PAGE_URLS.aftersale_list, status: "complete", active: true },
  };

  (globalThis as any).chrome = {
    runtime: {
      id: "test-ext-id",
      getManifest: () => ({ version: "0.3.14" }),
      getURL: (p: string) => `chrome-extension://test-ext-id/${p}`,
      sendMessage: async () => ({ ok: true }),
    },
    storage: {
      local: {
        get: async (key: string) => ({ [key]: storage[key] !== undefined ? structuredClone(storage[key]) : undefined }),
        set: async (items: Record<string, any>) => {
          for (const [k, v] of Object.entries(items)) storage[k] = structuredClone(v);
        },
        remove: async (k: string) => { delete storage[k]; },
      },
    },
    alarms: {
      get: async (name: string) => alarms.get(name),
      getAll: async () => [...alarms.values()],
      create: (name: string, info: { delayInMinutes?: number; periodInMinutes?: number }) => {
        alarmOps.push({ op: "create", name, period: info.periodInMinutes });
        alarms.set(name, { name, scheduledTime: Date.now() + (info.delayInMinutes ?? 1) * 60_000, periodInMinutes: info.periodInMinutes });
      },
      clear: async (name?: string) => {
        if (!name) return false;
        alarmOps.push({ op: "clear", name });
        return alarms.delete(name);
      },
    },
    tabs: {
      query: async () => [tabs[101]],
      get: async (id: number) => tabs[id] ?? tabs[101],
      update: async (id: number, props: { url?: string }) => {
        if (props.url) tabs[id]!.url = props.url;
        return tabs[id];
      },
      create: async (props: { url: string }) => {
        tabs[101]!.url = props.url;
        return tabs[101];
      },
      sendMessage: async (tabId: number, cmd: any) => {
        if (cmd.type === "COPILOT_PING") return { ok: true, data: { pageKind: classifyPageUrl(tabs[tabId]!.url) } };
        if (cmd.type === "COPILOT_WAIT_READY") return { ok: true, data: { ready: true } };
        if (cmd.type === "P0_CLOSE_BENIGN_POPUPS") return { ok: true, data: { closedCount: 0, closedLabels: [] } };
        if (cmd.type === "P0_SWITCH_ONLINE_POST_TAB") return { ok: true, data: { switched: true } };
        return opts?.onTabCommand ? { ok: true, data: await opts.onTabCommand(tabId, cmd) } : { ok: true, data: {} };
      },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
    },
    notifications: { create: () => {} },
  };
  return { storage, alarms, alarmOps };
}

test("1. URL classifier, concatenated 19-digit orderId extractor & 7-char province short-code parser", () => {
  const cases: Array<[string, string]> = [
    ["https://fxg.jinritemai.com/ffa/morder/logistics/online-post", "online_post"],
    ["https://fxg.jinritemai.com/ffa/logistics/parcelCenter", "parcel_center"],
    ["https://fxg.jinritemai.com/ffa/morder/order/list", "order_list"],
    ["https://fxg.jinritemai.com/ffa/merchant-aftersale-workbench/aftersale/list", "aftersale_list"],
    ["https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping", "shipping_bill"],
    ["https://fxg.jinritemai.com/ffa/morder/logistics/address-list", "address_list"],
    ["https://fxg.jinritemai.com/ffa/logistics-service/online-express/price-inquiry", "price_inquiry"],
    ["https://fxg.jinritemai.com/ffa/g/list", "goods_list"],
    ["https://im.jinritemai.com/pc_seller_v2/main/workspace", "unsupported"],
    ["https://mybank.icbc.com.cn/icbc/perbank/index.jsp", "unsupported"],
  ];
  for (const [url, expected] of cases) assert.equal(classifyPageUrl(url), expected);

  const ids = extractOrderIdsFromText("订单号6941234567890123456周* | 另一单6941234567890123457沈** | 运单770359917742954");
  assert.deepEqual(ids, ["6941234567890123456", "6941234567890123457"]);
  assert.equal(extractWeaverShortCode("D1-ZJ26108-林织巧"), "ZJ26108");
  assert.equal(extractWeaverShortCode("D1-WV-JZH-001-林织巧"), "WV-JZH-001");
  assert.equal(parseYuanTextToFen("¥3.14"), 314);
  assert.equal(parseYuanTextToFen("-0.50元"), -50);
  assert.equal(parseCstDateTimeMs("2026-12-06 16:30:00"), Date.parse("2026-12-06T16:30:00+08:00"));
});

test("2. P0-1 Five-Gate Hard Assertion Engine blocks every single mismatch and turns allGreen only when all 5 pass", () => {
  const green = evaluateFourDispatchGates(
    mkGateInput({
      targetOrderIds: ["6941000000000000001", "6941000000000000002"],
      selectedOrderIds: ["6941000000000000002", "6941000000000000001"],
      matchedAddressOptions: ["D1-ZJ26108-林织巧 138****1111 浙江省杭州市西湖区"],
      selectedAddressText: "D1-ZJ26108-林织巧 138****1111 浙江省杭州市西湖区",
      estimatedFreightFen: 283,
    }),
  );
  assert.equal(green.allGreen, true);
  assert.equal(green.gates.every((g) => g.passed), true);

  const dupAddr = evaluateFourDispatchGates(
    mkGateInput({ matchedAddressOptions: ["D1-ZJ26108-林织巧", "D1-ZJ26108-林织巧(旧)"], estimatedFreightFen: 310 }),
  );
  assert.equal(dupAddr.allGreen, false);
  assert.equal(dupAddr.gates[1]!.passed, false);

  const badCarrierAndAlert = evaluateFourDispatchGates(
    mkGateInput({
      selectedOrderIds: ["6941000000000000001", "6941000000000000099"],
      selectedCarrierText: "顺丰速运",
      estimatedFreightFen: 1200,
      blockingAlerts: ["检测到滑块安全验证"],
    }),
  );
  assert.equal(badCarrierAndAlert.allGreen, false);
  assert.equal(badCarrierAndAlert.gates[0]!.passed, false);
  assert.equal(badCarrierAndAlert.gates[2]!.passed, false);
  assert.equal(badCarrierAndAlert.gates[3]!.passed, false);
});

test("3. P0-2 / P0-3 / P1-4 deduplicateScrapedLogistics & aggregateScrapedBills enforce strict 揽件时间 and dual-row bill sum", () => {
  const deduped = deduplicateScrapedLogistics([
    { trackingNo: "JT2221925614293", externalOrderIds: ["6941000000000000001"], carrierLabel: "极兔速递", statusText: "已发货" },
    { trackingNo: "770359917742954", externalOrderIds: ["6941000000000000002"], carrierLabel: "申通快递", pickedUpAtText: "2026-12-06 16:30:00", anomalyTypes: ["即将发运超时"] },
    { trackingNo: "770359917742954", externalOrderIds: ["6941000000000000002"], carrierLabel: "申通快递", pickedUpAtText: "2026-12-06 16:30:00", anomalyTypes: ["揽收超时"] },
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
  const guard = evaluateAftersaleGuard({
    found: true,
    externalOrderId: "6941000000000000001",
    packageId: "pkg_001",
    packageStatus: "making",
    weaverNo: "ZJ26108",
    startedMakingAt: Date.parse("2026-12-06T09:00:00+08:00"),
    isMakingOrPast: true,
    skuSummary: "天真宝宝·sasa 挂件 ×1",
    bagQrCode: "BAG-081",
  });
  assert.equal(guard.severity, "danger");
  assert.match(guard.headline, /已开工/);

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

  const defaultRow = mkAddrRow({
    rowKey: "121515387",
    first5ColsText: "D1-ZJ26108-林织巧 | 默认发货地址 | 默认退货地址 | 浙江省杭州市",
    fullRowText: "D1-ZJ26108-林织巧 默认退货地址 删除",
    weaverNo: "ZJ26108",
    isDefaultAddress: true,
    isRemoteNoRecord: false,
  });
  const remoteRow = mkAddrRow();

  const defaultRowBlock = evaluateAddressDeleteLocks({ targetWeaverNo: "ZJ26108", inFlightPackageCount: 0, rows: [defaultRow, remoteRow] });
  assert.equal(defaultRowBlock.safeToDelete, false);
  assert.equal(defaultRowBlock.locks[1]!.passed, false);
  assert.equal(defaultRowBlock.remoteNoRecordRows.length, 1);

  const safeDelete = evaluateAddressDeleteLocks({ targetWeaverNo: "HB26109", inFlightPackageCount: 0, rows: [remoteRow] });
  assert.equal(safeDelete.safeToDelete, true);
  assert.equal(safeDelete.targetRowKey, "123993545");
});

test("5. Build artifact, manifest security boundaries & recursive content/background security source scan", async () => {
  const pkgIconStatBefore = fs.statSync(path.join(PKG_DIR, "icons/icon16.png")).mtimeMs;
  const { buildCopilotExtension } = await import("../../../../scripts/build-copilot.mjs");
  const buildRes = buildCopilotExtension();
  assert.equal(buildRes.ok, true);
  assert.equal(buildRes.manifestVersion, 3);
  assert.ok(buildRes.jsFilesChecked >= 8);
  assert.equal(fs.statSync(path.join(PKG_DIR, "icons/icon16.png")).mtimeMs, pkgIconStatBefore);

  const manifest = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "manifest.json"), "utf8"));
  const doudianCs = manifest.content_scripts.find((c: any) => c.js.includes("content.js"));
  const adminBridgeCs = manifest.content_scripts.find((c: any) => c.js.includes("adminBridge.js"));
  assert.deepEqual(doudianCs?.matches, ["https://fxg.jinritemai.com/*"]);
  assert.deepEqual(adminBridgeCs?.matches, [
    "https://gengduomi-d2gx44r3jda1fb1c4.tcloudbaseapp.com/*",
    "https://gengduomi-d2gx44r3jda1fb1c4-1440904924.tcloudbaseapp.com/*",
    "http://127.0.0.1/*",
    "http://localhost/*",
  ]);
  assert.ok(!JSON.stringify(manifest).includes("https://*.tcloudbaseapp.com/*"), "Wildcard *.tcloudbaseapp.com must be removed");
  assert.equal(manifest.content_scripts.length, 2);
  assert.ok(manifest.permissions.includes("alarms"));
  assert.ok(manifest.permissions.includes("notifications"));
  assert.doesNotMatch(JSON.stringify(manifest), /im\.jinritemai\.com|icbc|cmbchina|alipay|bank|955\d\d/i);

  const contentFiles = readAllTsFilesRecursive(path.join(PKG_DIR, "src/content"));
  const backgroundFiles = readAllTsFilesRecursive(path.join(PKG_DIR, "src/background"));
  assert.ok(contentFiles.length >= 1, "Expected src/content/*.ts files");
  assert.ok(backgroundFiles.length >= 1, "Expected src/background/**/*.ts files");

  for (const f of [...contentFiles, ...backgroundFiles]) {
    assert.doesNotMatch(f.content, /确定删除|同意退款|获取验证码/, `Forbidden button literal in ${f.relPath}`);
  }

  const allContentSrc = contentFiles.map((f) => f.content).join("\n");
  assert.match(allContentSrc, /async function handleVerifyAndSubmitDispatch[\s\S]*validateDoubleSnapshotEqual\(snap1,\s*snap2\)/);

  const swEntrySrc = fs.readFileSync(path.join(PKG_DIR, "src/background/serviceWorker.ts"), "utf8");
  assert.match(swEntrySrc, /if\s*\(sender\.id\s*!==\s*chrome\.runtime\.id\)\s*return\s+false/);
  assert.match(swEntrySrc, /message\.type\s*!==\s*"BG_ADMIN_BRIDGE_PAIR"\s*\|\|\s*!isAllowedAdminBridgeTabUrl\(sender\.tab\.url,\s*\{\s*configuredEndpointUrl:\s*currentSettings\.endpointUrl\s*\}\)/);
});

test("6. Cloud router alignment: admin.reportDoudianAnomalies idempotency & chrome-extension CORS preflight", async () => {
  const { db, ports, secret, now, ctx } = mkCloudFixture();
  const pkg: OrderPackageDoc = {
    _id: "pkg_anom_01",
    channel: "douyin_online",
    poolTarget: "live",
    orderIds: ["ord_anom_01"],
    externalOrderIds: ["6941000000000000088"],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [{
      skuCode: "TZ-SASA-01",
      qty: 1,
      standardMin: 90,
      yarnBomSnapshot: [],
      materialCostFen: asFen(200),
      craftFeeFen: asFen(2800),
      yarnPoolAccrualFen: asFen(400),
      weaverShipShareFen: asFen(300),
      saleType: "made_to_order",
    }],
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
  await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: "douyin_online:6941000000000000088", orderId: "ord_anom_01", packageId: "pkg_anom_01", createdAt: now });

  const first = await dispatchCloudAction(ctx, "admin.reportDoudianAnomalies", {
    items: [{ externalOrderId: "6941000000000000088", trackingNo: "JT888000111222", carrierCode: "jtexpress", anomalyTypes: ["即将揽收超时", "揽收超时"], anomalyDesc: "网点滞留" }],
  });
  assert.equal(first.ok, true);
  assert.equal((first as any).data.ticketsCreated, 1);

  const second = await dispatchCloudAction(ctx, "admin.reportDoudianAnomalies", {
    items: [{ externalOrderId: "6941000000000000088", trackingNo: "JT888000111222", carrierCode: "jtexpress", anomalyTypes: ["揽收超时"] }],
  });
  assert.equal(second.ok, true);
  assert.equal((second as any).data.ticketsCreated, 0);
  assert.equal((second as any).data.ticketsSkippedExisting, 1);

  const handler = createCloudMainHandler({
    wxCloud: {
      DYNAMIC_CURRENT_ENV: "test-env",
      init() {},
      database() {
        return {
          collection() { throw new Error("not used in OPTIONS preflight"); },
          startTransaction: async () => { throw new Error("not used"); },
          command: { in: (v: unknown) => v, gte: (v: unknown) => v, lte: (v: unknown) => v, gt: (v: unknown) => v, lt: (v: unknown) => v },
        } as any;
      },
      getWXContext() { return {}; },
    },
    ports,
    adminJwtSecret: secret,
  });
  const optRes = await handler({ httpMethod: "OPTIONS", path: "/wxtz-api", headers: { Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" } });
  assert.equal(optRes.statusCode, 204);
  assert.equal(optRes.headers["Access-Control-Allow-Origin"], undefined);

  await db.insert(COLLECTIONS.USERS, {
    _id: "usr_w_todo_01", phone: "13800009999", roles: ["weaver"], verifyLevel: "phone", pool: "live",
    weaverNo: "ZJ26108", realName: "林织巧", doudianShopId: "D1", doudianAddrSyncState: "pending_sync",
    doudianAddressAlias: "D1-ZJ26108-林织巧", funnelStage: "approved", acceptingOrders: true,
    dailyCapacityMin: 240, creditScore: 100, tags: [], acceptsTrial: false, restDays: [],
    stockQuota: {}, speedFactor: 1, consecutiveTimeouts: 0, createdAt: now, updatedAt: now,
  } as UserDoc);
  await db.insert(COLLECTIONS.ADDRESSES, {
    _id: "addr_todo_01", ownerUserId: "usr_w_todo_01", type: "weaver_send", contactName: "林织巧",
    contactPhone: "13800009999", province: "浙江省", city: "杭州市", district: "西湖区",
    detail: "文三路 88 号 2 栋 301", isDefault: true, createdAt: now, updatedAt: now,
  });
  const qRes = await dispatchCloudAction(ctx, "admin.listDoudianDispatchQueue", { doudianShopId: "D1" });
  assert.equal(qRes.ok, true);
  const todo = (qRes as any).data.addressTodos.find((t: any) => t.weaverNo === "ZJ26108");
  assert.equal(todo?.address?.contactPhone, "13800009999");
  assert.equal(todo?.address?.detail, "文三路 88 号 2 栋 301");
});

test("7. Strict fxg URL allowlist, CST formatters & plain-Chinese zero-jargon sidepanel HTML", () => {
  for (const [kind, url] of Object.entries(DOUDIAN_PAGE_URLS)) {
    assert.ok(url.startsWith("https://fxg.jinritemai.com/"), `Unexpected host for ${kind}: ${url}`);
    assert.equal(classifyPageUrl(url), kind);
  }
  const ts = Date.parse("2026-12-06T16:30:00Z");
  assert.equal(getCstDateKey(ts), "2026-12-07");
  assert.equal(formatCstHm(ts), "00:30");

  const html = fs.readFileSync(path.join(PKG_DIR, "src/sidepanel/sidepanel.html"), "utf8");
  assert.doesNotMatch(html, /Dry-Run|P0-1|P0-2|P0-3|P1-1|P1-2|DOM 直读|JWT/);
});

test("8. v0.3 Autopilot engine: Gate 5 no-refunded-orders lock, double-snapshot, fail-closed completeness, redaction & L0-L3 recovery", () => {
  const blockedKnownRefund = evaluateFourDispatchGates(
    mkGateInput({
      targetOrderIds: ["6941000000000000001", "6941000000000000002"],
      selectedOrderIds: ["6941000000000000001", "6941000000000000002"],
      matchedAddressOptions: ["D1-ZJ26108-林织巧 138****1111 浙江省杭州市西湖区"],
      selectedAddressText: "D1-ZJ26108-林织巧 138****1111 浙江省杭州市西湖区",
      knownRefundedOrderIds: ["6941000000000000002"],
    }),
  );
  assert.equal(blockedKnownRefund.allGreen, false);
  assert.equal(blockedKnownRefund.gates[4]!.id, "no_refunded_orders");
  assert.equal(blockedKnownRefund.gates[4]!.passed, false);
  assert.deepEqual(blockedKnownRefund.refundedOrderIds, ["6941000000000000002"]);

  const blockedRowRefund = evaluateFourDispatchGates(mkGateInput({ rowRefundedOrderIds: ["6941000000000000001"] }));
  assert.equal(blockedRowRefund.allGreen, false);
  assert.equal(blockedRowRefund.gates[4]!.passed, false);

  const greenSnap1 = evaluateFourDispatchGates(mkGateInput());
  assert.equal(validateDoubleSnapshotEqual(greenSnap1, { ...greenSnap1 }).valid, true);
  assert.equal(validateDoubleSnapshotEqual(greenSnap1, { ...greenSnap1, estimatedFreightFen: 350 }).valid, false);
  assert.equal(validateDoubleSnapshotEqual(greenSnap1, blockedKnownRefund).valid, false);

  assert.equal(verifyPageCompletenessForZeroRefund(0, { tableHeaderPresent: false, explicitEmptyStateVisible: false, hasNextPageButton: false, blockingAlerts: [] }).canCommit, false);
  assert.equal(verifyPageCompletenessForZeroRefund(0, { tableHeaderPresent: false, explicitEmptyStateVisible: true, hasNextPageButton: false, blockingAlerts: [] }).confirmZeroRefundsToday, true);
  assert.equal(verifyPageCompletenessForZeroRefund(2, { tableHeaderPresent: true, explicitEmptyStateVisible: false, hasNextPageButton: false, blockingAlerts: ["滑块安全验证"] }).canCommit, false);

  const clean = redactSensitiveText("联系 13812345678 令牌 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_abc123");
  assert.doesNotMatch(clean, /13812345678|eyJhbGci/);
  assert.match(clean, /138\*\*\*\*5678/);
  assert.match(clean, /\[REDACTED_JWT\]/);

  const baseRecovery = { weaverAlias: "D1-ZJ26108-林织巧", primaryCarrier: "中通快递", fallbackCarrier: "韵达快递", maxFreightFen: 600, l1MinConfidence: 0.95 };
  const dRefund = decideDispatchRecovery({ ...baseRecovery, report: blockedKnownRefund });
  assert.equal(dRefund.route, "escalate_l3");
  if (dRefund.route === "escalate_l3") {
    assert.equal(dRefund.kind, "refund_blocked");
    assert.equal(dRefund.pauseWave, false);
  }

  const dCaptcha = decideDispatchRecovery({
    ...baseRecovery,
    report: { ...greenSnap1, allGreen: false, blockingAlerts: ["检测到滑块安全验证"] },
    modelProposal: { action: "close_benign_popup", buttonText: "关闭", confidence: 0.99, reason: "try" },
  });
  assert.equal(dCaptcha.route, "escalate_l3");
  if (dCaptcha.route === "escalate_l3") {
    assert.equal(dCaptcha.kind, "captcha");
    assert.equal(dCaptcha.pauseWave, true);
  }

  const overFreightReport = evaluateFourDispatchGates(mkGateInput({ estimatedFreightFen: 750 }));
  assert.deepEqual(
    decideDispatchRecovery({
      ...baseRecovery,
      report: overFreightReport,
      modelProposal: { action: "switch_carrier", carrierName: "韵达快递", confidence: 0.97, reason: "乡镇更便宜" },
    }),
    { route: "retry_after_l0_action", action: "switch_carrier", value: "韵达快递" },
  );

  const dModelReject = decideDispatchRecovery({
    ...baseRecovery,
    report: overFreightReport,
    modelProposal: { action: "switch_carrier", carrierName: "顺丰速运", confidence: 0.99, reason: "unapproved" },
  });
  assert.equal(dModelReject.route, "escalate_l3");
  if (dModelReject.route === "escalate_l3") {
    assert.equal(dModelReject.kind, "freight_over_limit");
    assert.equal(dModelReject.suggestedFreightFen, 750);
  }

  assert.equal(computeHumanPaceDelayMs(4000, 9000, () => 0), 4000);
  assert.equal(computeHumanPaceDelayMs(4000, 9000, () => 1), 9000);
  assert.equal(computeHumanPaceDelayMs(4000, 9000, () => 0.5), 6500);
  assert.equal(shouldTripCircuitBreaker(1, 2), false);
  assert.equal(shouldTripCircuitBreaker(2, 2), true);
});

test("9. v0.3.2 Auto pending-ship filter & bounded pagination: fail-closed truncation, lookback cutoff & loop termination", () => {
  const basePage = { pageIndex: 2, maxPages: 15, hasNextButton: true, blockingAlerts: [] as string[], nextPageChanged: true };
  assert.deepEqual(shouldContinuePagination({ ...basePage, pageIndex: 1 }), { continueLoop: true, truncatedByMaxPages: false, stopReason: "continue" });
  assert.deepEqual(shouldContinuePagination({ ...basePage, pageIndex: 3, hasNextButton: false }), { continueLoop: false, truncatedByMaxPages: false, stopReason: "no_next_page" });
  assert.deepEqual(shouldContinuePagination({ ...basePage, reachedLookbackCutoff: true }), { continueLoop: false, truncatedByMaxPages: false, stopReason: "lookback_cutoff" });
  assert.equal(shouldContinuePagination({ ...basePage, blockingAlerts: ["检测到滑块安全验证"] }).stopReason, "blocking_alert");
  assert.deepEqual(shouldContinuePagination({ ...basePage, nextPageChanged: false }), { continueLoop: false, truncatedByMaxPages: true, stopReason: "page_unchanged" });
  assert.deepEqual(shouldContinuePagination({ ...basePage, pageIndex: 15 }), { continueLoop: false, truncatedByMaxPages: true, stopReason: "max_pages_reached" });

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

  assert.match(DOUDIAN_PAGE_URLS.order_list, /\?tab=stock_up$/);
  const allContentSrc = readAllTsFilesRecursive(path.join(PKG_DIR, "src/content")).map((f) => f.content).join("\n");
  assert.match(allContentSrc, /async function switchOrderListFilterTab/);
  assert.match(allContentSrc, /stock_up/);
  assert.match(allContentSrc, /child\)\?\(\\d\{18,22\}\)/);
  assert.match(allContentSrc, /measure-row/);
  assert.match(allContentSrc, /async function collectAcrossPages/);
});

test("11. Real Doudian DOM parsing (bracket SKU fallback, compact buyer name, CloudBase host_permissions & two-step drawer)", () => {
  assert.equal(extractSkuCodeFromOrderRowText("【钩织花】【004号】商家编码：TZ-SASA-01 默认x1"), "TZ-SASA-01");
  assert.equal(extractSkuCodeFromOrderRowText("【钩织花】【TZ-PAPA-02】默认x1"), "TZ-PAPA-02");
  assert.equal(extractSkuCodeFromOrderRowText("【钩织花】【004号】默认x1商品单ID:6932138755838934988"), "SKU-004");
  assert.equal(extractSkuCodeFromOrderRowText("普通测试商品 默认x1"), "");

  assert.equal(extractMaskedBuyerNameFromOrderRowText("待发货¥1.00熊*，1**********浙江省杭州市临安区锦北街道"), "熊*");
  assert.equal(extractMaskedBuyerNameFromOrderRowText("¥49.00周小*，138****6611江苏省苏州市"), "周小*");

  const manifest = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "manifest.json"), "utf8"));
  assert.ok(manifest.host_permissions.includes("https://*.app.tcloudbase.com/*"));

  const allContentSrc = readAllTsFilesRecursive(path.join(PKG_DIR, "src/content")).map((f) => f.content).join("\n");
  assert.match(allContentSrc, /function findOpenOnlinePostDrawer/);
  assert.match(allContentSrc, /预估总报价/);
  assert.match(allContentSrc, /expressCardActive/);
  assert.match(allContentSrc, /寄件并发货\(\?:[\[\(（]/);

  const allBgSrc = readAllTsFilesRecursive(path.join(PKG_DIR, "src/background")).map((f) => f.content).join("\n");
  assert.match(allBgSrc, /province:\s*r\.province/);
  assert.match(allBgSrc, /city:\s*r\.city/);
  assert.match(allBgSrc, /maskedName:\s*r\.maskedName/);
  assert.match(allBgSrc, /maskedPhone:\s*r\.maskedPhone/);
  assert.doesNotMatch(allBgSrc, /buyerProvince:\s*r\.province/);
});

// ==================== Wave 2C-3 P0 / P1 / P2 Production Hardening Regression Suite ====================

test("12. [S6-01] Alarm survival on cold start (diff-only) & CST catch-up window scheduler", async () => {
  const { alarms, alarmOps } = installMockChromeEnv();
  const baseSettings = { ...DEFAULT_COPILOT_SETTINGS, autopilotEnabled: true, orderSyncIntervalMin: 30 };

  const first = await syncAlarms(baseSettings);
  assert.deepEqual(first.created.sort(), [ALARM_DAILY_CLOCK, ALARM_ORDER_SYNC].sort());
  assert.equal(alarms.size, 2);

  alarmOps.length = 0;
  const second = await syncAlarms(baseSettings);
  assert.deepEqual(second.created, []);
  assert.deepEqual(second.cleared, []);
  assert.deepEqual(second.unchanged.sort(), [ALARM_DAILY_CLOCK, ALARM_ORDER_SYNC].sort());
  assert.equal(alarmOps.length, 0);

  const third = await syncAlarms({ ...baseSettings, orderSyncIntervalMin: 15 });
  assert.deepEqual(third.created, [ALARM_ORDER_SYNC]);
  assert.deepEqual(third.unchanged, [ALARM_DAILY_CLOCK]);

  const cst0934 = Date.parse("2026-12-06T09:34:00+08:00");
  const cst1542 = Date.parse("2026-12-06T15:42:00+08:00");
  const sched = { reconcileTimeCst: "09:30", dispatchTimeCst: "15:30" };
  assert.equal(decideScheduledDailyTask({ nowMs: cst0934, settings: sched, daily: { dateKey: "2026-12-06" } }), "reconcile");
  assert.equal(decideScheduledDailyTask({ nowMs: cst0934, settings: sched, daily: { dateKey: "2026-12-06", reconcileDateKey: "2026-12-06" } }), null);
  assert.equal(decideScheduledDailyTask({ nowMs: cst1542, settings: sched, daily: { dateKey: "2026-12-06", reconcileDateKey: "2026-12-06" } }), "dispatch");
  assert.equal(decideScheduledDailyTask({ nowMs: cst1542, settings: sched, daily: { dateKey: "2026-12-06", reconcileDateKey: "2026-12-06", dispatchAttemptedDateKey: "2026-12-06" } }), null);
});

test("13. [S6-02] MV3 30s SW termination survival (persisted wave state machine) & alarm pause guards", async () => {
  assert.equal(shouldBlockAlarmForPhase("paused_captcha"), true);
  assert.equal(shouldBlockAlarmForPhase("paused_circuit_breaker"), true);
  assert.equal(shouldBlockAlarmForPhase("paused_auth_expired"), true);
  assert.equal(shouldBlockAlarmForPhase("awaiting_confirm"), true);
  assert.equal(shouldBlockAlarmForPhase("idle"), false);

  const storage: Record<string, any> = {
    [SETTINGS_KEY]: { ...DEFAULT_COPILOT_SETTINGS, autopilotEnabled: true, adminToken: "mock.jwt.token", adminTokenExpiresAt: Date.now() + 3 * 3_600_000, autopilotMode: "assist_fill" },
  };
  const groups = [
    mkDispatchGroup("usr_w1", "ZJ26101", "6941000000000000101"),
    mkDispatchGroup("usr_w2", "ZJ26102", "6941000000000000102"),
  ];

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.listDoudianDispatchQueue") return new Response(JSON.stringify({ ok: true, data: { groups, addressTodos: [] } }), { status: 200 });
    if (req.action === "admin.importDouyinLogistics") return new Response(JSON.stringify({ ok: true, data: { pickupScheduledUpdated: 1, shippedUpdated: 0 } }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({
      storage,
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_SCRAPE_AFTERSALES_DOM") {
          return { rows: [], completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1, truncatedByMaxPages: false } };
        }
        if (cmd.type === "P0_PREPARE_DISPATCH_GROUP") {
          const alias = cmd.payload.doudianAddressAlias;
          return {
            report: evaluateFourDispatchGates(mkGateInput({ targetOrderIds: cmd.payload.targetOrderIds, selectedOrderIds: cmd.payload.targetOrderIds, weaverNo: cmd.payload.weaverNo, matchedAddressOptions: [alias], selectedAddressText: alias, estimatedFreightFen: 280 })),
            steps: ["prepared"],
            duplicateAddressDetected: false,
            verifiedUniqueAddressCount: 1,
            matchedAddressOptions: [alias],
          };
        }
        if (cmd.type === "P0_SCRAPE_SHIPPED_WAYBILLS") {
          return { rows: [{ trackingNo: "ZT1234567890", externalOrderIds: ["6941000000000000101"], carrierLabel: "中通快递" }] };
        }
        return {};
      },
    });
    resetStateStoreMemoryForTest();

    const startRes = await runDispatchWave();
    assert.equal(startRes.ok, true);
    assert.equal(getLiveState().phase, "awaiting_confirm");
    assert.equal(getLiveState().cursor, 0);
    assert.equal(getLiveState().pendingConfirm?.weaverNo, "ZJ26101");
    assert.equal(storage[AUTOPILOT_STATE_KEY].queue.length, 2);

    // Simulate MV3 SW termination + blocked alarm while awaiting_confirm
    resetStateStoreMemoryForTest();
    assert.equal(getLiveState().pendingConfirm, null);
    let alarmTriggered = false;
    const alarmRes = await handleAlarmEvent(
      { name: ALARM_ORDER_SYNC, scheduledTime: Date.now() },
      { runAutoOrderSync: async () => { alarmTriggered = true; }, runAutoReconcile: async () => {}, runDispatchWave: async () => {} },
    );
    assert.equal(alarmRes.executed, "skipped");
    assert.equal(alarmTriggered, false);

    // Confirm weaver #1 after cold restart -> advances to weaver #2
    const step1 = await handleConfirmPendingDispatch("submit");
    assert.equal(step1.acknowledged, true);
    assert.equal(getLiveState().phase, "awaiting_confirm");
    assert.equal(getLiveState().cursor, 1);
    assert.equal(getLiveState().waveCompletedWeavers, 1);
    assert.equal(getLiveState().pendingConfirm?.weaverNo, "ZJ26102");

    // Second cold restart -> skip weaver #2 -> completes wave
    resetStateStoreMemoryForTest();
    const step2 = await handleConfirmPendingDispatch("skip");
    assert.equal(step2.acknowledged, true);
    assert.equal(getLiveState().phase, "idle");
    assert.equal(getLiveState().running, false);
    assert.equal(getLiveState().waveCompletedWeavers, 1);
    assert.equal(getLiveState().waveSkippedWeavers, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("14. [S6-03] Gate 2 strict unique address lock: rejects stale selector, prefix collisions & persisted duplicates", () => {
  const staleSelected = evaluateFourDispatchGates(mkGateInput({ selectedAddressText: "D1-HB26109-上一位织女" }));
  assert.equal(staleSelected.allGreen, false);
  assert.equal(staleSelected.gates[1]!.passed, false);

  const prefixCollision = evaluateFourDispatchGates(mkGateInput({ matchedAddressOptions: ["D1-ZJ261080-张某"], selectedAddressText: "D1-ZJ261080-张某" }));
  assert.equal(prefixCollision.allGreen, false);
  assert.equal(prefixCollision.gates[1]!.passed, false);

  const persistedDup = evaluateFourDispatchGates(mkGateInput({ matchedAddressOptions: [], duplicateAddressDetected: true, verifiedUniqueCount: 2 }));
  assert.equal(persistedDup.allGreen, false);
  assert.equal(persistedDup.gates[1]!.passed, false);
  assert.match(persistedDup.gates[1]!.detail, /重复地址/);

  const verifiedClosed = evaluateFourDispatchGates(mkGateInput({ matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueCount: 1 }));
  assert.equal(verifiedClosed.allGreen, true);
  assert.equal(verifiedClosed.gates[1]!.passed, true);
});

test("15. [S6-04] Gate 5 triple bypass fix: aftersale order extraction, fail-closed pagination & prior cache retention", async () => {
  const extracted = extractAftersaleOrderIdsFromRowText(
    "售后单号：7999000000000000001 | 订单编号：6941000000000000001 | 关联订单号：6941000000000000002 | 退款中",
  );
  assert.deepEqual(extracted, ["6941000000000000001", "6941000000000000002"]);

  const storage: Record<string, any> = {
    [AUTOPILOT_STATE_KEY]: { liveRefundedOrderIds: ["6941000000000000999"], exceptions: [], recentLogs: [] },
  };
  installMockChromeEnv({
    storage,
    onTabCommand: (_tabId, cmd) =>
      cmd.type === "P0_SCRAPE_AFTERSALES_DOM"
        ? { rows: [], completeness: { tableHeaderPresent: false, explicitEmptyStateVisible: false, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1, truncatedByMaxPages: false } }
        : {},
  });
  resetStateStoreMemoryForTest();

  const res = await refreshLiveRefundsAndFlagMakingAlerts({ ...DEFAULT_COPILOT_SETTINGS, adminToken: "tok" });
  assert.equal(res.completeGuard.canCommit, false);
  assert.deepEqual(getLiveState().liveRefundedOrderIds, ["6941000000000000999"]);
});

test("16. [S6-05] Page-index-independent fingerprints & freight bill deduplication", () => {
  const fp1 = buildContentPageFingerprint(["JT1|配送费（预扣）|180|2026-12-06|B1"]);
  const fp2 = buildContentPageFingerprint(["JT1|配送费（预扣）|180|2026-12-06|B1"]);
  assert.equal(fp1, fp2);
  assert.doesNotMatch(fp1, /p\d+_r\d+/);

  for (const f of readAllTsFilesRecursive(path.join(PKG_DIR, "src/content"))) {
    assert.doesNotMatch(f.content, /p\$\{pageIndex\}/, `Page index embedded in ${f.relPath}`);
  }

  const agg = aggregateScrapedBills([
    { trackingNo: "JT2221925614293", amountFen: 180, feeType: "配送费（预扣）", settlementTimestamp: "2026-12-06 10:00", billId: "B1" },
    { trackingNo: "JT2221925614293", amountFen: 180, feeType: "配送费（预扣）", settlementTimestamp: "2026-12-06 10:00", billId: "B1" },
    { trackingNo: "JT2221925614293", amountFen: 100, feeType: "配送费", settlementTimestamp: "2026-12-07 08:00", billId: "B2" },
    { trackingNo: "JT2221925614293", amountFen: 100, feeType: "配送费", settlementTimestamp: "2026-12-07 08:00", billId: "B2" },
  ]);
  assert.deepEqual(agg.errors, []);
  assert.equal(agg.duplicatesSkipped, 2);
  assert.deepEqual(agg.bills, [{ trackingNo: "JT2221925614293", totalCostFen: 280, lineCount: 2 }]);
});

test("17. [S6-06] Filter pickup_scheduled packages & quarantine dirty_addr_changed / non-synced weavers", () => {
  const result = filterAndQuarantineDispatchGroups([
    mkDispatchGroup("w_mixed", "ZJ26101", "6941000000000000001,6941000000000000002", {
      doudianAddressAlias: "D1-ZJ26101-甲",
      packageCount: 2,
      pickupScheduledCount: 1,
      unscheduledCommaOrderIds: undefined,
      riskLevel: "same_sku",
      packages: [
        { packageId: "p1", externalOrderIds: ["6941000000000000001"], skuSummary: "TZ-01x1", buyerCity: "杭州市", shipmentStatus: "pickup_scheduled", trackingNo: "ZT111" },
        { packageId: "p2", externalOrderIds: ["6941000000000000002"], skuSummary: "TZ-01x1", buyerCity: "南京市" },
      ],
    }),
    mkDispatchGroup("w_all_scheduled", "ZJ26102", "6941000000000000003", {
      doudianAddressAlias: "D1-ZJ26102-乙",
      pickupScheduledCount: 1,
      unscheduledCommaOrderIds: undefined,
      packages: [{ packageId: "p3", externalOrderIds: ["6941000000000000003"], skuSummary: "TZ-01x1", buyerCity: "苏州市", shipmentStatus: "pickup_scheduled", trackingNo: "ZT222" }],
    }),
    mkDispatchGroup("w_dirty", "ZJ26103", "6941000000000000004", {
      doudianAddressAlias: "D1-ZJ26103-丙",
      doudianAddrSyncState: "dirty_addr_changed",
      unscheduledCommaOrderIds: undefined,
    }),
  ]);
  assert.equal(result.skippedAlreadyScheduledCount, 1);
  assert.equal(result.runnable.length, 1);
  assert.equal(result.runnable[0]!.weaverId, "w_mixed");
  assert.equal(result.runnable[0]!.commaOrderIds, "6941000000000000002");
  assert.equal(result.quarantined.length, 1);
  assert.equal(result.quarantined[0]!.weaverId, "w_dirty");
});

test("18. [S6-07] Synchronous mutex, memoized cold-start hydration (zero inbox wipe) & serialized storage queue", async () => {
  const storage: Record<string, any> = {
    [AUTOPILOT_STATE_KEY]: {
      exceptions: [{ id: "persisted:1", kind: "system_error", severity: "warn", title: "旧异常", detail: "必须保留", createdAt: 1 }],
      recentLogs: [],
      liveRefundedOrderIds: ["6941000000000000777"],
    },
  };
  installMockChromeEnv({ storage });
  resetStateStoreMemoryForTest();

  assert.equal(tryAcquireWorkflowLockSync("dispatch_wave"), true);
  assert.equal(tryAcquireWorkflowLockSync("auto_order_sync"), false);
  releaseWorkflowLock("dispatch_wave");
  assert.equal(tryAcquireWorkflowLockSync("auto_order_sync"), true);
  releaseWorkflowLock("auto_order_sync");

  await Promise.all(
    Array.from({ length: 8 }, (_, idx) =>
      upsertException({ id: `concurrent:${idx}`, kind: "dispatch_blocked", severity: "warn", title: `异常 ${idx}`, detail: `详情 ${idx}`, createdAt: idx + 10 }, false),
    ),
  );
  await persistAutopilotState();
  await ensureHydrated();

  assert.equal(getLiveState().exceptions.length, 9);
  assert.ok(getLiveState().exceptions.some((e) => e.id === "persisted:1"));
  assert.equal(storage[AUTOPILOT_STATE_KEY].exceptions.length, 9);
});

test("19. [S6-08 ~ S6-18] Hardening checks: disabled-button/post-click submit, Lock1 fail-closed, auth/URL/PII/carrier/Gate4", async () => {
  const onlinePostSrc = fs.readFileSync(path.join(PKG_DIR, "src/content/onlinePost.ts"), "utf8");
  const primitivesSrc = fs.readFileSync(path.join(PKG_DIR, "src/content/domPrimitives.ts"), "utf8");
  assert.match(primitivesSrc, /function findClickableButtonByText/);
  assert.match(primitivesSrc, /aria-disabled/);
  assert.match(onlinePostSrc, /ambiguous:\s*true/);
  assert.match(onlinePostSrc, /hasVisibleSubmitSuccessToast/);

  const unknownLock1 = evaluateAddressDeleteLocks({
    targetWeaverNo: "ZJ26108",
    inFlightPackageCount: null,
    rows: [mkAddrRow({ rowKey: "r1", first5ColsText: "D1-ZJ26108-林织巧 | 浙江省", fullRowText: "D1-ZJ26108-林织巧 浙江省", weaverNo: "ZJ26108", isRemoteNoRecord: false })],
  });
  assert.equal(unknownLock1.safeToDelete, false);
  assert.equal(unknownLock1.locks[0]!.passed, false);

  const encodeJwt = (exp: number) => `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "admin", exp })).toString("base64url")}.sig`;
  const now = Date.parse("2026-12-06T15:00:00+08:00");
  const expMsSoon = now + 15 * 60_000;
  const expSecOk = Math.floor((now + 90 * 60_000) / 1000);
  assert.equal(decodeJwtExpMs(encodeJwt(expMsSoon)), expMsSoon);
  assert.equal(decodeJwtExpMs(encodeJwt(expSecOk)), expSecOk * 1000);
  assert.equal(isTokenExpiringSoon(expMsSoon, 30 * 60_000, now), true);
  assert.equal(isTokenExpiringSoon(expSecOk * 1000, 30 * 60_000, now), false);

  assert.equal(isAllowedExternalEndpointUrl("https://api.example.com/wxtz-api"), true);
  assert.equal(isAllowedExternalEndpointUrl("http://127.0.0.1:3880/wxtz-api"), true);
  assert.equal(isAllowedExternalEndpointUrl("http://localhost:3880/wxtz-api"), true);
  assert.equal(isAllowedExternalEndpointUrl("http://evil.example.com/wxtz-api"), false);
  assert.equal(isAllowedExternalEndpointUrl("javascript:alert(1)"), false);

  const redactedAddr = redactSensitiveText("D1-ZJ26108-林织巧 13812345678 浙江省杭州市西湖区文三路88号2栋301室");
  assert.doesNotMatch(redactedAddr, /文三路|301室|13812345678/);
  assert.match(redactedAddr, /ZJ26108/);
  assert.match(redactedAddr, /\[REDACTED_ADDR\]/);

  const origFetch = globalThis.fetch;
  let capturedAuth = "";
  let capturedBody: Record<string, unknown> = {};
  globalThis.fetch = (async (_u: any, init: any) => {
    capturedAuth = String(init?.headers?.Authorization ?? "");
    capturedBody = JSON.parse(String(init?.body ?? "{}"));
    return new Response(JSON.stringify({ ok: true, data: { pong: true } }), { status: 200 });
  }) as any;
  try {
    await invokeWxtzApi("https://api.example.com/wxtz-api", "secret.jwt.token", "admin.overview", {});
    assert.equal(capturedAuth, "Bearer secret.jwt.token");
    assert.equal(capturedBody.adminToken, "secret.jwt.token");
  } finally {
    globalThis.fetch = origFetch;
  }

  for (const [raw, norm] of [["内蒙古", "内蒙古自治区"], ["广西", "广西壮族自治区"], ["新疆", "新疆维吾尔自治区"], ["北京", "北京市"], ["浙江", "浙江省"]] as const) {
    assert.equal(normalizeProvinceName(raw), norm);
  }
  assert.equal(parseCstDateTimeMs("揽件时间：2026-12-06 16:30:00"), Date.parse("2026-12-06T16:30:00+08:00"));
  assert.notEqual(extractMaskedBuyerNameFromOrderRowText("无买家信息", "6941000000000000001"), extractMaskedBuyerNameFromOrderRowText("无买家信息", "6941000000000000002"));

  assert.notEqual(normalizeCarrierCode("ready"), "yunda");
  assert.notEqual(normalizeCarrierCode("transfer"), "shunfeng");
  assert.notEqual(normalizeCarrierCode("adjust"), "jd");
  assert.equal(normalizeCarrierCode("JT"), "jtexpress");
  assert.equal(normalizeCarrierCode("ZTO"), "zhongtong");

  const badAddrAndHighFreight = evaluateFourDispatchGates(mkGateInput({ matchedAddressOptions: ["D1-HB26109-错人"], selectedAddressText: "D1-HB26109-错人", estimatedFreightFen: 900 }));
  const dec = decideDispatchRecovery({
    report: badAddrAndHighFreight,
    weaverAlias: "D1-ZJ26108-林织巧",
    primaryCarrier: "中通快递",
    fallbackCarrier: "韵达快递",
    maxFreightFen: 600,
    l1MinConfidence: 0.95,
    modelProposal: { action: "switch_carrier", carrierName: "", confidence: 0.99, reason: "empty" },
  });
  assert.equal(dec.route, "escalate_l3");
  if (dec.route === "escalate_l3") assert.equal(dec.kind, "dispatch_blocked");

  const zeroFreightReport = evaluateFourDispatchGates(mkGateInput({ estimatedFreightFen: 0 }));
  assert.equal(zeroFreightReport.gates[3]!.passed, false);
  assert.match(zeroFreightReport.gates[3]!.detail, /计价异常|禁止下单/);
  assert.doesNotMatch(zeroFreightReport.gates[3]!.detail, /≤ 上限/);
});

test("20. [Audit #3] Aftersale status classification parity with CSV parser & fail-closed on unrecognized status", () => {
  const sampleStatuses: Array<[string, "closed" | "refunded" | "refunding" | "unknown"]> = [
    ["售后关闭", "closed"],
    ["退款关闭", "closed"],
    ["买家已撤销", "closed"],
    ["已撤销", "closed"],
    ["已取消", "closed"],
    ["商家已拒绝", "closed"],
    ["已拒绝", "closed"],
    ["退款成功", "refunded"],
    ["售后完成", "refunded"],
    ["已退款", "refunded"],
    ["待商家处理", "refunding"],
    ["退款中", "refunding"],
    ["售后处理中", "refunding"],
    ["待买家退货", "refunding"],
    ["退货中", "refunding"],
    ["待商家收货", "refunding"],
    ["待平台处理", "refunding"],
    ["神秘新状态XYZ", "unknown"],
  ];

  for (const [statusText, expected] of sampleStatuses) {
    const domRes = classifyAftersaleStatusText(statusText, { isFullRowText: false });
    assert.equal(domRes.status, expected, `Cell classification mismatch for "${statusText}"`);

    const csvRes = mapDouyinRefundRows([
      ["订单号", "售后状态", "原因"],
      ["6941000000000000101", statusText, "测试"],
    ]);
    if (expected === "closed") {
      assert.equal(csvRes.errors.length, 0);
      assert.equal(csvRes.rows.length, 0);
      assert.equal(csvRes.skippedClosedCount, 1);
    } else if (expected === "unknown") {
      assert.ok(csvRes.errors.length > 0, `CSV should reject unknown status "${statusText}"`);
      assert.equal(csvRes.rows.length, 0);
    } else {
      assert.equal(csvRes.errors.length, 0);
      assert.equal(csvRes.rows.length, 1);
      assert.equal(csvRes.rows[0]!.refundStatus, expected);
    }
  }

  // Full-row fallback mode must not confuse "退货退款" type or buyer's "取消" reason with status
  assert.equal(
    classifyAftersaleStatusText("售后单号：7990000000000000001 | 订单编号：6941000000000000101 | 退货退款 | 售后关闭", { isFullRowText: true }).status,
    "closed",
  );
  assert.equal(
    classifyAftersaleStatusText("售后单号：7990000000000000002 | 订单编号：6941000000000000102 | 仅退款 | 买家已撤销", { isFullRowText: true }).status,
    "closed",
  );
  assert.equal(
    classifyAftersaleStatusText("售后单号：7990000000000000003 | 订单编号：6941000000000000103 | 仅退款 | 待商家处理 | 原因：拍错了想取消", { isFullRowText: true }).status,
    "refunding",
  );
  assert.equal(
    classifyAftersaleStatusText("售后单号：7990000000000000004 | 订单编号：6941000000000000104 | 商家已拒绝，待平台介入", { isFullRowText: true }).status,
    "refunding",
  );
  assert.equal(
    classifyAftersaleStatusText("售后单号：7990000000000000005 | 订单编号：6941000000000000105 | 仅退款 | 神秘新状态XYZ", { isFullRowText: true }).status,
    "unknown",
  );

  // Fail-closed completeness guard when any row has an unrecognized status (even if other rows succeeded)
  const guard = verifyPageCompletenessForZeroRefund(3, {
    tableHeaderPresent: true,
    explicitEmptyStateVisible: false,
    blockingAlerts: [],
    hasNextPageButton: false,
    pagesScraped: 1,
    truncatedByMaxPages: false,
    unrecognizedStatusCount: 1,
  });
  assert.equal(guard.canCommit, false);
  assert.match(guard.blockReason ?? "", /无法识别状态/);
});

test("21. [Audit #1 & #2] awaiting_confirm notifies, expires after 30m TTL to unblock alarms, and confirm_countdown re-scans live refunds before submit", async () => {
  const ORDER = "6941000000000000501";
  const storage: Record<string, any> = {
    [SETTINGS_KEY]: {
      ...DEFAULT_COPILOT_SETTINGS,
      autopilotEnabled: true,
      adminToken: "mock.jwt.token",
      adminTokenExpiresAt: Date.now() + 72 * 3_600_000,
      autopilotMode: "confirm_countdown",
    },
  };
  const groups = [mkDispatchGroup("usr_w501", "ZJ26501", ORDER)];
  const notifications: Array<{ id: string; title: string }> = [];
  let aftersaleRows: Array<{ externalOrderId: string; refundStatus: "refunding" | "refunded"; rawStatusText: string }> = [];
  let targetedAftersaleQueries = 0;
  let fullAftersaleScrapes = 0;
  let submitCalls = 0;

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.listDoudianDispatchQueue") return new Response(JSON.stringify({ ok: true, data: { groups, addressTodos: [] } }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, data: { found: false } }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({
      storage,
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_QUERY_AFTERSALES_BY_ORDERS") {
          targetedAftersaleQueries++;
          return {
            rows: aftersaleRows,
            queried: true,
            completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: aftersaleRows.length === 0, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1, truncatedByMaxPages: false },
          };
        }
        if (cmd.type === "P0_SCRAPE_AFTERSALES_DOM") {
          fullAftersaleScrapes++;
          return {
            rows: aftersaleRows,
            completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: aftersaleRows.length === 0, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1, truncatedByMaxPages: false },
          };
        }
        if (cmd.type === "P0_PREPARE_DISPATCH_GROUP") {
          const alias = cmd.payload.doudianAddressAlias;
          return {
            report: evaluateFourDispatchGates(mkGateInput({ targetOrderIds: cmd.payload.targetOrderIds, selectedOrderIds: cmd.payload.targetOrderIds, weaverNo: cmd.payload.weaverNo, matchedAddressOptions: [alias], selectedAddressText: alias, estimatedFreightFen: 290, knownRefundedOrderIds: cmd.payload.knownRefundedOrderIds })),
            steps: ["prepared"],
            duplicateAddressDetected: false,
            verifiedUniqueAddressCount: 1,
            matchedAddressOptions: [alias],
          };
        }
        if (cmd.type === "P0_VERIFY_AND_SUBMIT_DISPATCH") {
          submitCalls++;
          return { submitted: true, reason: "ok", report: evaluateFourDispatchGates(mkGateInput({ targetOrderIds: cmd.payload.targetOrderIds, selectedOrderIds: cmd.payload.targetOrderIds, weaverNo: cmd.payload.weaverNo })) };
        }
        if (cmd.type === "P0_SCRAPE_SHIPPED_WAYBILLS") return { rows: [] };
        return {};
      },
    });
    (globalThis as any).chrome.notifications = {
      create: (id: string, opts: { title: string }) => { notifications.push({ id, title: opts.title }); },
    };
    resetStateStoreMemoryForTest();

    // Part A: Wave starts fast (0 full 15-page aftersale crawls) and notifies on entering awaiting_confirm
    await runDispatchWave();
    assert.equal(getLiveState().phase, "awaiting_confirm");
    assert.equal(fullAftersaleScrapes, 0, "Should not crawl 15 pages of aftersale_list up front when orders are found in 待寄件");
    assert.ok(notifications.some((n) => n.id.includes("awaiting_confirm")), "Should notify operator on entering awaiting_confirm");
    assert.equal(isPendingConfirmExpired(getLiveState(), Date.now() + 10 * 60_000), false);
    assert.equal(isPendingConfirmExpired(getLiveState(), Date.now() + CONFIRM_WAIT_LEASE_TTL_MS + 1000), true);

    // Part B: Within TTL, buyer requests refund -> confirm_countdown runs targeted query & blocks submit
    aftersaleRows = [{ externalOrderId: ORDER, refundStatus: "refunding", rawStatusText: "待商家处理" }];
    const confirmRes = await handleConfirmPendingDispatch("submit");
    assert.equal(confirmRes.acknowledged, true);
    assert.equal(targetedAftersaleQueries, 1, "Must run targeted aftersale query right before confirm submit");
    assert.equal(submitCalls, 0, "Must NEVER submit an order refunded while awaiting confirm");
    assert.equal(getLiveState().waveSkippedWeavers, 1);
    assert.ok(getLiveState().exceptions.some((e) => e.kind === "refund_blocked" && e.externalOrderId === ORDER));

    // Part C: Past 30-min TTL + cold SW restart -> alarm expires awaiting_confirm and runs next-day scheduled task
    aftersaleRows = [];
    getLiveState().liveRefundedOrderIds = [];
    notifications.length = 0;
    await runDispatchWave();
    assert.equal(getLiveState().phase, "awaiting_confirm");

    const realNow = Date.now;
    const later = realNow() + 26 * 3_600_000;
    Date.now = () => later;
    try {
      resetStateStoreMemoryForTest(); // cold SW restart
      let orderSyncRan = false;
      const alarmRes = await handleAlarmEvent(
        { name: ALARM_ORDER_SYNC, scheduledTime: later },
        { runAutoOrderSync: async () => { orderSyncRan = true; }, runAutoReconcile: async () => {}, runDispatchWave: async () => {} },
        later,
      );
      assert.equal(alarmRes.executed, "order_sync", "Expired awaiting_confirm must unblock scheduled alarms");
      assert.equal(orderSyncRan, true);
      assert.equal(getLiveState().phase, "idle");
      assert.equal(getLiveState().running, false);
      assert.ok(getLiveState().exceptions.some((e) => e.id.startsWith("confirm_expired:")));

      // Stale confirm click after expiry is safely refused
      const staleClick = await handleConfirmPendingDispatch("submit");
      assert.equal(staleClick.acknowledged, false);
      assert.equal(submitCalls, 0);
    } finally {
      Date.now = realNow;
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("22. [Audit #4] Silent background tasks use a dedicated inactive workerTabId and never hijack the operator's active tab", async () => {
  const storage: Record<string, any> = {
    [SETTINGS_KEY]: { ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.token", adminTokenExpiresAt: Date.now() + 3 * 3_600_000 },
  };
  const tabs = new Map<number, { id: number; url: string; status: string; active: boolean }>([
    [101, { id: 101, url: DOUDIAN_PAGE_URLS.address_list, status: "complete", active: true }],
  ]);
  let nextTabId = 200;
  const updatedTabIds: number[] = [];
  const activatedTabIds: number[] = [];

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.getCopilotStateSnapshot") {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          knownActiveExternalOrderIds: [],
          readyDispatchGroups: [],
          deferredDispatchCount: 0,
          autoReshipTasks: [],
          urgentCancelShipments: [],
          flagSyncTasks: [],
          pickupTrackingOrderIds: [],
          addressTodos: [],
        },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({ storage });
    (globalThis as any).chrome.tabs = {
      query: async (q: { active?: boolean; url?: string[] }) => {
        const list = [...tabs.values()];
        if (q.active) return list.filter((t) => t.active);
        return list;
      },
      get: async (id: number) => {
        const t = tabs.get(id);
        if (!t) throw new Error("No tab");
        return t;
      },
      create: async (props: { url: string; active?: boolean }) => {
        const id = ++nextTabId;
        const tab = { id, url: props.url, status: "complete", active: Boolean(props.active) };
        tabs.set(id, tab);
        if (props.active) activatedTabIds.push(id);
        return tab;
      },
      update: async (id: number, props: { url?: string; active?: boolean }) => {
        const tab = tabs.get(id)!;
        if (props.url) tab.url = props.url;
        if (props.active !== undefined) tab.active = props.active;
        updatedTabIds.push(id);
        if (props.active) activatedTabIds.push(id);
        return tab;
      },
      sendMessage: async (tabId: number, cmd: any) => {
        const tab = tabs.get(tabId)!;
        if (cmd.type === "COPILOT_PING") return { ok: true, data: { pageKind: classifyPageUrl(tab.url) } };
        if (cmd.type === "COPILOT_WAIT_READY") return { ok: true, data: { ready: true } };
        if (cmd.type === "P0_CLOSE_BENIGN_POPUPS") return { ok: true, data: { closedCount: 0, closedLabels: [] } };
        if (cmd.type === "P0_SCRAPE_ONLINE_POST_PENDING") return { ok: true, data: { rows: [], warnings: [], completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 } } };
        if (cmd.type === "P0_SCRAPE_ORDERS_DOM") return { ok: true, data: { rows: [], warnings: [], completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 } } };
        if (cmd.type === "P0_SCRAPE_AFTERSALES_DOM") return { ok: true, data: { rows: [], completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 } } };
        return { ok: true, data: {} };
      },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
    };
    resetStateStoreMemoryForTest();

    const syncRes = await runAutoOrderSync();
    assert.equal(syncRes.ok, true);
    assert.equal(tabs.get(101)!.url, DOUDIAN_PAGE_URLS.address_list, "Operator's active address_list tab must remain untouched");
    assert.equal(tabs.get(101)!.active, true);
    assert.equal(updatedTabIds.includes(101), false, "Background sync must never update active tab 101");
    assert.deepEqual(activatedTabIds, [], "Background sync must never steal window focus with active:true");
    assert.equal(getLiveState().workerTabId, 201, "Should create and remember one dedicated background worker tab");
    assert.equal(tabs.get(201)!.url, DOUDIAN_PAGE_URLS.online_post, "Single-page state-diff sync parks directly on online_post");
    assert.equal(tabs.size, 2);

    // Also ensure avoidTabId prevents overwriting an open dispatch tab
    const bgRes = await ensureDoudianPage("aftersale_list", 500, 101, { background: true, avoidTabId: 101 });
    assert.equal(bgRes.tabId, 201);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("23. [Audit #7 & #9] Unrelated exception dismissal preserves pause phase & confirm error resets running state", async () => {
  const storage: Record<string, any> = {
    [SETTINGS_KEY]: {
      ...DEFAULT_COPILOT_SETTINGS,
      adminToken: "mock.jwt.token",
      adminTokenExpiresAt: Date.now() + 3 * 3_600_000,
      autopilotMode: "confirm_countdown",
    },
  };
  installMockChromeEnv({ storage });
  resetStateStoreMemoryForTest();

  // Audit #7: Dismissing refund_blocked during paused_captcha must NOT clear paused_captcha
  await upsertException({ id: "refund_block:usr_1", kind: "refund_blocked", severity: "critical", title: "退单拦截", detail: "已拦停" }, false);
  await pauseAutopilot("paused_captcha", { id: "captcha:pre_dispatch_refund", kind: "captcha", severity: "critical", title: "遇安全验证", detail: "请划滑块" });
  assert.equal(getLiveState().phase, "paused_captcha");

  const dismissUnrelated = await resolveExceptionState("refund_block:usr_1");
  assert.equal(dismissUnrelated.resumed, false);
  assert.equal(getLiveState().phase, "paused_captcha");

  const resolveCaptcha = await resolveExceptionState("captcha:pre_dispatch_refund");
  assert.equal(resolveCaptcha.resumed, true);
  assert.equal(getLiveState().phase, "idle");

  // Pure guard matrix for circuit breaker vs truncation warning
  assert.equal(
    canResumeFromResolvedException(
      "paused_circuit_breaker",
      { id: "system:orders_truncated", kind: "system_error" },
      [{ id: "system:circuit_breaker", kind: "system_error" }],
    ),
    false,
  );
  assert.equal(
    canResumeFromResolvedException("paused_circuit_breaker", { id: "system:circuit_breaker", kind: "system_error" }, []),
    true,
  );

  // Audit #9: Throwing inside handleConfirmPendingDispatch must reset running=false, phase=idle and record exception
  const groups = [mkDispatchGroup("usr_w9", "ZJ26901", "6941000000000000901")];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.listDoudianDispatchQueue") return new Response(JSON.stringify({ ok: true, data: { groups, addressTodos: [] } }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, data: { found: false } }), { status: 200 });
  }) as any;
  let shouldThrowOnSubmit = false;
  try {
    installMockChromeEnv({
      storage,
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_SCRAPE_AFTERSALES_DOM") return { rows: [], completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 } };
        if (cmd.type === "P0_PREPARE_DISPATCH_GROUP") {
          const alias = cmd.payload.doudianAddressAlias;
          return { report: evaluateFourDispatchGates(mkGateInput({ targetOrderIds: cmd.payload.targetOrderIds, selectedOrderIds: cmd.payload.targetOrderIds, weaverNo: cmd.payload.weaverNo, matchedAddressOptions: [alias], selectedAddressText: alias })), steps: [], verifiedUniqueAddressCount: 1, matchedAddressOptions: [alias] };
        }
        if (cmd.type === "P0_VERIFY_AND_SUBMIT_DISPATCH" && shouldThrowOnSubmit) throw new Error("页面脚本断开连接");
        return {};
      },
    });
    resetStateStoreMemoryForTest();
    await runDispatchWave();
    assert.equal(getLiveState().phase, "awaiting_confirm");
    shouldThrowOnSubmit = true;

    await assert.rejects(() => handleConfirmPendingDispatch("submit"), /页面脚本断开连接/);
    assert.equal(getLiveState().running, false, "running must reset to false after confirm error");
    assert.equal(getLiveState().phase, "idle", "phase must reset to idle after confirm error");
    assert.equal(getLiveState().leaseUntilMs, undefined);
    assert.ok(getLiveState().exceptions.some((e) => e.id === "system:confirm_dispatch_error"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("24. [Audit #5 & #8] getVisibleBlockingModals ignores open drawer carrier text & post-click submit alerts are always ambiguous", () => {
  const onlinePostSrc = fs.readFileSync(path.join(PKG_DIR, "src/content/onlinePost.ts"), "utf8");
  assert.doesNotMatch(onlinePostSrc, /ambiguous:\s*false/, "Post-click alerts must never be marked non-ambiguous");
  assert.match(onlinePostSrc, /targetIds\.every\(\(id\)\s*=>\s*!remainingIds\.has\(id\)\)/, "Drawer-close without toast must verify target orders left pending list");

  // Minimal DOM mock to run real getVisibleBlockingModals() directly in Node
  const origDoc = (globalThis as any).document;
  const origWin = (globalThis as any).window;
  const origLoc = (globalThis as any).location;
  const origHtmlEl = (globalThis as any).HTMLElement;

  class MockElement {
    className: string;
    textContent: string;
    attrs: Record<string, string>;
    children: MockElement[] = [];
    constructor(opts: { className?: string; textContent?: string; attrs?: Record<string, string>; children?: MockElement[] }) {
      this.className = opts.className ?? "";
      this.textContent = opts.textContent ?? "";
      this.attrs = opts.attrs ?? {};
      this.children = opts.children ?? [];
    }
    getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
    getBoundingClientRect() { return { width: 400, height: 300 }; }
    contains(other: unknown): boolean {
      if (other === this) return true;
      return this.children.some((c) => c.contains(other));
    }
  }

  const realAlertInsideDrawer = new MockElement({ attrs: { role: "alert" }, textContent: "余额不足，无法下单" });
  const drawerWithNonBlockingCarrierNote = new MockElement({
    className: "arco-drawer-wrapper",
    attrs: { role: "dialog" },
    textContent: "发货地址 D1-ZJ26108-林织巧 发货物流商 中通快递 部分地区超区 预估总报价 ¥2.90 寄件并发货",
  });

  (globalThis as any).HTMLElement = MockElement;
  (globalThis as any).window = { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) };
  (globalThis as any).location = { hostname: "fxg.jinritemai.com", pathname: "/ffa/morder/logistics/online-post", search: "" };

  let activeAlertNodes: MockElement[] = [drawerWithNonBlockingCarrierNote];
  (globalThis as any).document = {
    body: { innerText: "" },
    querySelector: (sel: string) => (sel.includes("#order_id") ? drawerWithNonBlockingCarrierNote : null),
    querySelectorAll: (sel: string) => {
      if (sel.includes("drawer-content")) return [drawerWithNonBlockingCarrierNote];
      return activeAlertNodes;
    },
  };

  try {
    // Drawer itself contains "超区" on a carrier card -> must NOT trigger a blocking modal
    assert.deepEqual(getVisibleBlockingModals(), []);

    // Real error alert inside drawer MUST still be detected
    drawerWithNonBlockingCarrierNote.children = [realAlertInsideDrawer];
    activeAlertNodes = [drawerWithNonBlockingCarrierNote, realAlertInsideDrawer];
    const alerts = getVisibleBlockingModals();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!, /余额不足/);

    // Real Doudian aurora-alert-info banner inside drawer MUST NOT falsely block Gate 4
    const realInfoBanner = new MockElement({
      className: "aurora-alert aurora-alert-info index-module_tip__E5bIb",
      attrs: { role: "alert" },
      textContent: "发起寄件后请将运单号后4位标记在包裹上，商家可以选择自行打印面单或者由快递员打印面单",
    });
    drawerWithNonBlockingCarrierNote.children = [realInfoBanner];
    activeAlertNodes = [drawerWithNonBlockingCarrierNote, realInfoBanner];
    assert.deepEqual(getVisibleBlockingModals(), []);
  } finally {
    (globalThis as any).document = origDoc;
    (globalThis as any).window = origWin;
    (globalThis as any).location = origLoc;
    (globalThis as any).HTMLElement = origHtmlEl;
  }
});

test("25. [Live Exp #3 & #6] Per-package freight check passes 2x¥3.39=¥6.78 and blocks mixed [¥2.80, ¥9.00] hidden under average", () => {
  const twoNormal = evaluateFourDispatchGates(
    mkGateInput({
      targetOrderIds: ["6932147748391452620", "6932141050511392716"],
      selectedOrderIds: ["6932147748391452620", "6932141050511392716"],
      estimatedFreightFen: 678,
      perPackageFreightFen: [339, 339],
      maxFreightFen: 600,
    }),
  );
  assert.equal(twoNormal.allGreen, true, "2 packages at ¥3.39 each (total ¥6.78) must pass single-package limit ¥6.00");
  assert.equal(twoNormal.maxSinglePackageFreightFen, 339);

  const oneExpensiveHiddenInAvg = evaluateFourDispatchGates(
    mkGateInput({
      targetOrderIds: ["6932147748391452620", "6932141050511392716"],
      selectedOrderIds: ["6932147748391452620", "6932141050511392716"],
      estimatedFreightFen: 1180,
      perPackageFreightFen: [280, 900],
      maxFreightFen: 600,
    }),
  );
  assert.equal(oneExpensiveHiddenInAvg.allGreen, false, "Single package ¥9.00 > ¥6.00 must be blocked even though avg ¥5.90 <= ¥6.00");
  assert.equal(oneExpensiveHiddenInAvg.gates[3]!.passed, false);
  assert.equal(oneExpensiveHiddenInAvg.maxSinglePackageFreightFen, 900);

  const sumMismatch = evaluateFourDispatchGates(
    mkGateInput({
      targetOrderIds: ["6932147748391452620", "6932141050511392716"],
      selectedOrderIds: ["6932147748391452620", "6932141050511392716"],
      estimatedFreightFen: 800,
      perPackageFreightFen: [339, 339],
      maxFreightFen: 600,
    }),
  );
  assert.equal(sumMismatch.allGreen, false, "Per-package sum mismatch against footer total must fail closed");
});

test("26. [Live Exp #1, #5, #6] Cancelled waybill filter, completed parcel anomaly filter, and buyer-note/risk-tag detector", () => {
  // Cancelled waybills in 已寄件 must be ignored
  assert.equal(isCancelledShippedWaybillText("321509974848155韵达快递 | 商家取消快递员：吴刚 取消原因：不想寄/下错单了 | 已发货售后待处理"), true);
  assert.equal(isCancelledShippedWaybillText("JT2221925614293极兔速递 | 商家取消 | 已关闭退款成功"), true);
  assert.equal(isCancelledShippedWaybillText("321510017570620韵达快递 | 待揽收快递员：陆宣红 | 已发货-"), false);

  // Completed anomalies in 包裹中心 must NOT generate active tickets
  assert.deepEqual(extractActiveParcelAnomalies("即将发运超时已完结揽收超时已完结"), []);
  assert.deepEqual(extractActiveParcelAnomalies("即将揽收超时已完结"), []);
  assert.deepEqual(extractActiveParcelAnomalies("无异常"), []);
  assert.deepEqual(extractActiveParcelAnomalies("即将揽收超时已完结 滞留"), ["滞留"]);
  assert.deepEqual(extractActiveParcelAnomalies("即将发运超时"), ["即将发运超时"]);

  // Buyer remarks & Doudian shipping risk tags on 待寄件 rows
  assert.deepEqual(detectOrderRowRiskFlags("待发货- | 1件 | 【钩织花】【003号】", ""), []);
  assert.deepEqual(detectOrderRowRiskFlags("待发货- | 1件", "-"), []);
  const noteFlags = detectOrderRowRiskFlags("待发货- | 已改地址 | 1件", "不要发韵达请发顺丰");
  assert.ok(noteFlags.some((f) => f.includes("留言/备注")));
  assert.ok(noteFlags.includes("已改地址"));
  assert.deepEqual(detectOrderRowRiskFlags("待发货- | 双地址 | 推迟发货", ""), ["双地址", "推迟发货"]);
});

test("27. [Live Exp On-Demand Missing-Order Attribution] Auto-refunded or already-shipped order dropped cleanly; remaining orders ship", async () => {
  const O1_REFUNDED = "6941000000000000701";
  const O2_GOOD = "6941000000000000702";
  const O3_SHIPPED = "6941000000000000703";
  const O4_UNEXPLAINED = "6941000000000000704";

  const storage: Record<string, any> = {
    [SETTINGS_KEY]: {
      ...DEFAULT_COPILOT_SETTINGS,
      adminToken: "mock.jwt.token",
      adminTokenExpiresAt: Date.now() + 3 * 3_600_000,
      autopilotMode: "full_auto",
      minPaceDelayMs: 1500,
      maxPaceDelayMs: 1500,
    },
  };
  const groups = [
    mkDispatchGroup("usr_w701", "ZJ26701", `${O1_REFUNDED},${O2_GOOD},${O3_SHIPPED}`, {
      packageCount: 3,
      unscheduledPackageCount: 3,
      packages: [
        { packageId: "p1", externalOrderIds: [O1_REFUNDED], bagQrCode: "BAG-1", skuSummary: "TZ-01x1", buyerCity: "杭州市" },
        { packageId: "p2", externalOrderIds: [O2_GOOD], bagQrCode: "BAG-2", skuSummary: "TZ-01x1", buyerCity: "苏州市" },
        { packageId: "p3", externalOrderIds: [O3_SHIPPED], bagQrCode: "BAG-3", skuSummary: "TZ-01x1", buyerCity: "南京市" },
      ],
    }),
    mkDispatchGroup("usr_w702", "ZJ26702", O4_UNEXPLAINED),
  ];

  const syncedRefunds: string[] = [];
  const syncedShipped: string[] = [];
  const submittedBatches: string[][] = [];

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.listDoudianDispatchQueue") return new Response(JSON.stringify({ ok: true, data: { groups, addressTodos: [] } }), { status: 200 });
    if (req.action === "admin.commitDouyinCsv") {
      for (const r of req.payload.refundRows ?? []) syncedRefunds.push(r.externalOrderId);
      return new Response(JSON.stringify({ ok: true, data: { createdPackages: 0, cancelledPreMake: 1 } }), { status: 200 });
    }
    if (req.action === "admin.importDouyinLogistics") {
      for (const r of req.payload.rows ?? []) syncedShipped.push(r.externalOrderId);
      return new Response(JSON.stringify({ ok: true, data: { pickupScheduledUpdated: 1, shippedUpdated: 0 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: { found: false } }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({
      storage,
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_PREPARE_DISPATCH_GROUP") {
          const ids: string[] = cmd.payload.targetOrderIds;
          const present = ids.filter((id) => id === O2_GOOD);
          const missing = ids.filter((id) => id !== O2_GOOD);
          const alias = cmd.payload.doudianAddressAlias;
          return {
            report: evaluateFourDispatchGates(mkGateInput({
              targetOrderIds: ids,
              selectedOrderIds: present,
              weaverNo: cmd.payload.weaverNo,
              matchedAddressOptions: missing.length === 0 ? [alias] : [],
              selectedAddressText: missing.length === 0 ? alias : "",
              primaryCarrier: "韵达快递",
              fallbackCarrier: "中通快递",
              selectedCarrierText: "韵达快递",
              estimatedFreightFen: 339,
              perPackageFreightFen: missing.length === 0 ? [339] : undefined,
            })),
            steps: [],
            verifiedUniqueAddressCount: missing.length === 0 ? 1 : 0,
            matchedAddressOptions: missing.length === 0 ? [alias] : [],
            foundOrderIds: present,
            missingOrderIds: missing,
            riskFlaggedOrders: [],
            rowRefundedOrderIds: [],
          };
        }
        if (cmd.type === "P0_SCRAPE_SHIPPED_WAYBILLS") {
          const qIds: string[] = cmd.payload?.orderIds ?? [];
          if (qIds.includes(O3_SHIPPED)) {
            return { rows: [{ trackingNo: "321510019999999", externalOrderIds: [O3_SHIPPED], carrierLabel: "韵达快递" }] };
          }
          return { rows: [] };
        }
        if (cmd.type === "P0_QUERY_AFTERSALES_BY_ORDERS") {
          const qIds: string[] = cmd.payload.orderIds;
          const rows = qIds.includes(O1_REFUNDED)
            ? [{ externalOrderId: O1_REFUNDED, refundStatus: "refunded", rawStatusText: "退款成功" }]
            : [];
          return { rows, queried: true, completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: rows.length === 0, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 } };
        }
        if (cmd.type === "P0_VERIFY_AND_SUBMIT_DISPATCH") {
          submittedBatches.push(cmd.payload.targetOrderIds);
          return {
            submitted: true,
            reason: "ok",
            report: evaluateFourDispatchGates(mkGateInput({
              targetOrderIds: cmd.payload.targetOrderIds,
              selectedOrderIds: cmd.payload.targetOrderIds,
              weaverNo: cmd.payload.weaverNo,
              primaryCarrier: "韵达快递",
              fallbackCarrier: "中通快递",
              selectedCarrierText: "韵达快递",
              estimatedFreightFen: 339,
            })),
          };
        }
        return {};
      },
    });
    resetStateStoreMemoryForTest();

    const waveRes = await runDispatchWave();
    assert.equal(waveRes.ok, true);
    assert.deepEqual(submittedBatches, [[O2_GOOD]], "Should drop refunded O1 & shipped O3 and cleanly ship remaining O2");
    assert.deepEqual(syncedRefunds, [O1_REFUNDED], "Should sync discovered refund O1 back to backend");
    assert.deepEqual(syncedShipped, [O3_SHIPPED], "Should sync already-shipped O3 waybill back to backend");
    assert.ok(getLiveState().exceptions.some((e) => e.id === "dispatch_blocked:usr_w702"), "Unexplained missing O4 must fail closed");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("28. [Live Exp Risk Guards] Switch-violation pre-flight blocks wave; collision_high_risk downgrades full_auto to manual confirm", async () => {
  const storage: Record<string, any> = {
    [SETTINGS_KEY]: {
      ...DEFAULT_COPILOT_SETTINGS,
      adminToken: "mock.jwt.token",
      adminTokenExpiresAt: Date.now() + 3 * 3_600_000,
      autopilotMode: "full_auto",
    },
  };
  const collisionGroup = mkDispatchGroup("usr_col", "ZJ26801", "6941000000000000801,6941000000000000802", {
    packageCount: 2,
    unscheduledPackageCount: 2,
    riskLevel: "collision_high_risk",
    packages: [
      { packageId: "pc1", externalOrderIds: ["6941000000000000801"], bagQrCode: "BAG-A", skuSummary: "SKU-001x1", buyerCity: "杭州市" },
      { packageId: "pc2", externalOrderIds: ["6941000000000000802"], bagQrCode: "BAG-B", skuSummary: "SKU-002x1", buyerCity: "杭州市" },
    ],
  });
  let submitCalls = 0;

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.listDoudianDispatchQueue") return new Response(JSON.stringify({ ok: true, data: { groups: [collisionGroup], addressTodos: [] } }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({
      storage,
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_PREPARE_DISPATCH_GROUP") {
          const alias = cmd.payload.doudianAddressAlias;
          return {
            report: evaluateFourDispatchGates(mkGateInput({
              targetOrderIds: cmd.payload.targetOrderIds,
              selectedOrderIds: cmd.payload.targetOrderIds,
              weaverNo: cmd.payload.weaverNo,
              matchedAddressOptions: [alias],
              selectedAddressText: alias,
              primaryCarrier: "韵达快递",
              fallbackCarrier: "中通快递",
              selectedCarrierText: "韵达快递",
              estimatedFreightFen: 678,
              perPackageFreightFen: [339, 339],
            })),
            steps: [],
            verifiedUniqueAddressCount: 1,
            matchedAddressOptions: [alias],
          };
        }
        if (cmd.type === "P0_VERIFY_AND_SUBMIT_DISPATCH") { submitCalls++; return { submitted: true, reason: "ok", report: {} }; }
        return {};
      },
    });
    resetStateStoreMemoryForTest();

    // Part A: Unresolved switch_violation blocks wave start
    await upsertException({ id: "switch:auto_merge", kind: "switch_violation", severity: "critical", title: "自动合并开关为开", detail: "请关闭" }, false);
    const blockedWave = await runDispatchWave();
    assert.equal(blockedWave.ok, false);
    assert.match(blockedWave.summary, /防呆开关/);
    assert.equal(submitCalls, 0);

    // Part B: Clear switch violation -> full_auto STILL downgrades collision_high_risk into awaiting_confirm!
    await resolveExceptionState("switch:auto_merge");
    const waveRes = await runDispatchWave();
    assert.equal(waveRes.ok, true);
    assert.equal(submitCalls, 0, "collision_high_risk must NEVER silently auto-submit even in full_auto");
    assert.equal(getLiveState().phase, "awaiting_confirm");
    assert.match(getLiveState().pendingConfirm?.riskWarning ?? "", /同城多款混发高危组/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("29. [v0.4.0 Real-Time Extractors] Countdown deadline, courier phone, dynamic cutoff, state-diff sets, and blocked/JD carrier routing", () => {
  const now = Date.UTC(2026, 11, 7, 6, 0, 0);
  const deadline = parsePromisedShipDeadlineMs("承诺发货27小时07分钟59秒内发货及揽收 2026/12/06 18:46:02", now);
  assert.equal(deadline, now + ((27 * 60 + 7) * 60 + 59) * 1000);

  const meta = extractCourierMetaFromShippedRowText("待揽收 快递员：陆宣红，15758841339 网点电话：0571-28218472");
  assert.deepEqual(meta, { courierName: "陆宣红", courierPhone: "15758841339", stationPhone: "0571-28218472" });

  assert.deepEqual(extractCarrierCutoffFromCardText("京东物流 每单 ¥7.2 起 19:30前下单，当日揽收"), { hour: 19, minute: 30 });
  assert.deepEqual(extractCarrierCutoffFromCardText("韵达快递 每单 ¥3.83 起 17:00前下单，当日揽收"), { hour: 17, minute: 0 });
  assert.deepEqual(extractDoudianOrderTags("催发货 明日达 预约发货"), ["预约发货", "催发货", "明日达"]);

  const diff = computeStateDiffOrderSets(["A", "B", "C"], ["B", "D"]);
  assert.deepEqual(diff, { newOrderIds: ["A", "C"], vanishedOrderIds: ["D"] });

  const cards = [
    { carrierName: "韵达快递", carrierCode: "yunda", priceFen: 339, cutoff: { hour: 17, minute: 0 } },
    { carrierName: "极兔速递", carrierCode: "jtexpress", priceFen: 344, cutoff: { hour: 17, minute: 0 } },
    { carrierName: "中通快递", carrierCode: "zhongtong", priceFen: 409, cutoff: { hour: 17, minute: 0 } },
    { carrierName: "京东物流", carrierCode: "jd", priceFen: 720, cutoff: { hour: 19, minute: 30 } },
  ];
  assert.equal(selectBestAllowedCarrierFromCards(cards, { primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", blockedCarriers: ["yunda"] })?.carrierCode, "zhongtong");
  assert.equal(selectBestAllowedCarrierFromCards(cards, { primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", excludedCarriers: ["yunda", "zhongtong"] })?.carrierCode, "jtexpress");
  assert.equal(selectBestAllowedCarrierFromCards(cards, { primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", preferJdUrgentRelay: true })?.carrierCode, "jd");

  // Gate 3 allows JD at ¥7.20 when preferJdUrgentRelay is true and rejects blocked carriers
  const jdGate = evaluateFourDispatchGates(mkGateInput({
    primaryCarrier: "韵达快递",
    fallbackCarrier: "中通快递",
    selectedCarrierText: "京东物流",
    preferJdUrgentRelay: true,
    estimatedFreightFen: 720,
    maxFreightFen: 600,
  }));
  assert.equal(jdGate.allGreen, true);

  const blockedGate = evaluateFourDispatchGates(mkGateInput({
    primaryCarrier: "韵达快递",
    fallbackCarrier: "中通快递",
    selectedCarrierText: "韵达快递",
    blockedCarriers: ["yunda"],
    estimatedFreightFen: 339,
    maxFreightFen: 600,
  }));
  assert.equal(blockedGate.allGreen, false);
  assert.equal(blockedGate.gates[2]!.passed, false);

  const deduped = deduplicateScrapedLogistics([
    { trackingNo: "321510017570620", externalOrderIds: ["6932132695728619468"], carrierCode: "yunda", courierName: "陆宣红", courierPhone: "15758841339", stationPhone: "0571-28218472" },
  ]);
  assert.equal(deduped.rows[0]!.courierName, "陆宣红");
  assert.equal(deduped.rows[0]!.courierPhone, "15758841339");
});

test("30. [v0.4.0 Single-Page State-Diff Self-Healing] Ingests new orders, auto-reships no-show, syncs 4-color flag, and signals instant dispatch", async () => {
  const storage: Record<string, any> = {
    [SETTINGS_KEY]: {
      ...DEFAULT_COPILOT_SETTINGS,
      adminToken: "mock.jwt.token",
      adminTokenExpiresAt: Date.now() + 3 * 3_600_000,
      autopilotMode: "full_auto",
      enableInternalFlagSync: true,
      enableZeroHumanAutoReship: true,
    },
  };
  const committedPayloads: any[] = [];
  const reshipRecorded: any[] = [];
  const flagsRecorded: any[] = [];
  const syncedLogistics: any[] = [];

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.getCopilotStateSnapshot") {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          knownActiveExternalOrderIds: ["6941000000000000902"],
          readyDispatchGroups: [mkDispatchGroup("usr_w9", "ZJ26901", "6941000000000000905")],
          deferredDispatchCount: 0,
          autoReshipTasks: [{
            packageId: "pkg_reship_1",
            externalOrderIds: ["6941000000000000903"],
            weaverId: "usr_w9",
            weaverNo: "ZJ26901",
            doudianAddressAlias: "D1-ZJ26901-王织女",
            trackingNo: "YD_OLD_1",
            failedCarrierCode: "yunda",
            excludedCarriers: ["yunda"],
            blockedCarriers: [],
            preferJdUrgentRelay: false,
            reason: "织女反馈快递员未上门",
          }],
          urgentCancelShipments: [],
          flagSyncTasks: [{ packageId: "pkg_flag_1", externalOrderIds: ["6941000000000000901"], flagColor: "yellow" }],
          pickupTrackingOrderIds: ["6941000000000000904"],
          addressTodos: [],
        },
      }), { status: 200 });
    }
    if (req.action === "admin.previewDouyinCsv") return new Response(JSON.stringify({ ok: true, data: { valid: true, blockingErrors: [] } }), { status: 200 });
    if (req.action === "admin.commitDouyinCsv") {
      committedPayloads.push(req.payload);
      return new Response(JSON.stringify({ ok: true, data: { createdPackages: 1, autoDispatchedCount: 1, cancelledPreMake: 0, earlyRefundChoiceQueued: 1 } }), { status: 200 });
    }
    if (req.action === "admin.importDouyinLogistics") {
      syncedLogistics.push(...(req.payload.rows ?? []));
      return new Response(JSON.stringify({ ok: true, data: { pickupScheduledUpdated: 0, shippedUpdated: 1 } }), { status: 200 });
    }
    if (req.action === "admin.recordAutoReship") {
      reshipRecorded.push(req.payload);
      return new Response(JSON.stringify({ ok: true, data: { carrierAutoBlocked: "yunda" } }), { status: 200 });
    }
    if (req.action === "admin.recordSyncedDoudianFlags") {
      flagsRecorded.push(...(req.payload.items ?? []));
      return new Response(JSON.stringify({ ok: true, data: { updatedCount: 1 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({
      storage,
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_SCRAPE_ONLINE_POST_PENDING") {
          return {
            rows: [{
              externalOrderId: "6941000000000000901", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4900,
              province: "浙江省", city: "杭州市", maskedName: "陈*", maskedPhone: "130****0001",
              promisedShipDeadlineAt: Date.now() + 24 * 3600_000, doudianRiskTags: ["催发货"],
            }],
            warnings: [],
            completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: false, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 },
          };
        }
        if (cmd.type === "P0_SCRAPE_SHIPPED_WAYBILLS") {
          if (cmd.payload?.orderIds?.includes("6941000000000000904")) {
            return {
              rows: [{
                trackingNo: "JT_PICKED_1", externalOrderIds: ["6941000000000000904"], carrierCode: "jtexpress",
                courierName: "陆宣红", courierPhone: "15758841339", pickedUpAtMs: Date.now(), statusText: "已揽收",
              }],
            };
          }
          return { rows: [] };
        }
        if (cmd.type === "P0_QUERY_AFTERSALES_BY_ORDERS") {
          return {
            queried: true,
            rows: [{ externalOrderId: "6941000000000000902", refundStatus: "refunded", rawStatusText: "退款成功" }],
            completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: false, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 },
          };
        }
        if (cmd.type === "P0_CANCEL_AND_RESHIP_ORDER") {
          return {
            reshipped: true, reason: "已自动换发极兔", newTrackingNo: "JT_NEW_888", newCarrierCode: "jtexpress",
            courierName: "陈师傅", courierPhone: "13900009999",
          };
        }
        if (cmd.type === "P1_APPLY_INTERNAL_FLAGS") {
          return { applied: true, count: cmd.payload.orderIds.length, reason: "ok" };
        }
        return {};
      },
    });
    resetStateStoreMemoryForTest();

    const res = await runAutoOrderSync();
    assert.equal(res.ok, true);
    assert.equal(res.shouldTriggerDispatch, true, "Must signal immediate auto-dispatch when eligible sealed groups exist");
    assert.equal(committedPayloads.length, 1);
    assert.equal(committedPayloads[0].autoDispatchNow, true);
    assert.equal(committedPayloads[0].enableEarlyMakeRefundChoice, true);
    assert.equal(committedPayloads[0].orderRows[0].externalOrderId, "6941000000000000901");
    assert.equal(committedPayloads[0].refundRows[0].externalOrderId, "6941000000000000902");
    assert.equal(syncedLogistics[0].courierPhone, "15758841339");
    assert.equal(reshipRecorded.length, 1);
    assert.equal(reshipRecorded[0].newTrackingNo, "JT_NEW_888");
    assert.equal(flagsRecorded.length, 1);
    assert.equal(flagsRecorded[0].flagColor, "yellow");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("31. [v0.4.1 Zero-Touch Auth & Auto-Recovery] Pairing code, rolling 30d refresh, localhost bootstrap & auto-resume from captcha", async () => {
  // 1. Pairing code round-trip, validation & redaction
  const code = encodePairingCode({
    endpointUrl: "https://wxtz.service.tcloudbase.com/wxtz-api",
    deviceId: "dev_0123456789abcdef",
    refreshToken: "wxtzrt_secret_refresh_token_123456",
  });
  assert.ok(code.startsWith("wxtz-pair:"));
  const parsed = parsePairingCode(code);
  assert.equal(parsed?.endpointUrl, "https://wxtz.service.tcloudbase.com/wxtz-api");
  assert.equal(parsed?.deviceId, "dev_0123456789abcdef");
  assert.equal(parsed?.refreshToken, "wxtzrt_secret_refresh_token_123456");
  assert.equal(parsePairingCode("wxtz-pair:invalid"), null);
  assert.equal(isLocalhostEndpointUrl("http://127.0.0.1:3880/wxtz-api"), true);
  assert.equal(isLocalhostEndpointUrl("https://evil.example.com/wxtz-api"), false);
  const redacted = redactSensitiveText(`err ${code} tok wxtzrt_secret_refresh_token_123456`);
  assert.doesNotMatch(redacted, /wxtzrt_secret|wxtz-pair:ey/);

  // 2. Rolling 30-day silent refresh & single-flight deduplication
  const origFetch = globalThis.fetch;
  let refreshHits = 0;
  const storage: Record<string, any> = {
    [SETTINGS_KEY]: {
      ...DEFAULT_COPILOT_SETTINGS,
      endpointUrl: "https://wxtz.service.tcloudbase.com/wxtz-api",
      adminToken: "",
      deviceId: "dev_0123456789abcdef",
      refreshToken: "wxtzrt_old_refresh_token_999999",
      refreshTokenExpiresAt: Date.now() + 20 * 86_400_000,
    },
  };
  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url);
    if (u.endsWith("/__dev/bootstrap")) {
      return new Response(JSON.stringify({
        ok: true,
        apiUrl: "http://127.0.0.1:3880/wxtz-api",
        adminToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJsb2NhbCIsImV4cCI6MTk5OTk5OTk5OTAwMH0.sig_local",
      }), { status: 200 });
    }
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.refreshSession") {
      refreshHits++;
      return new Response(JSON.stringify({
        ok: true,
        data: {
          token: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiIsImV4cCI6MTk5OTk5OTk5OTAwMH0.sig_fresh",
          expiresAt: Date.now() + 12 * 3_600_000,
          deviceId: "dev_0123456789abcdef",
          refreshToken: "wxtzrt_rotated_refresh_token_8888",
          refreshExpiresAt: Date.now() + 30 * 86_400_000,
        },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({
      storage,
      tabUrl: DOUDIAN_PAGE_URLS.online_post,
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "COPILOT_WAIT_READY") return { ready: true, authExpired: false, blockingAlerts: [] };
        return {};
      },
    });
    resetStateStoreMemoryForTest();
    await pauseAutopilot("paused_auth_expired", { id: "auth:expired", kind: "auth_expired", severity: "critical", title: "过期", detail: "过期" });

    // Concurrent refresh calls coalesce into 1 network request (single-flight)
    const [r1, r2] = await Promise.all([tryAutoConnectOrRefreshSession(), tryAutoConnectOrRefreshSession()]);
    assert.equal(r1.connected, true);
    assert.equal(r2.connected, true);
    assert.equal(refreshHits, 1);
    assert.equal(storage[SETTINGS_KEY].refreshToken, "wxtzrt_rotated_refresh_token_8888");
    assert.equal(getLiveState().phase, "idle");

    // 3. Localhost zero-click bootstrap
    storage[SETTINGS_KEY] = { ...DEFAULT_COPILOT_SETTINGS, endpointUrl: "http://127.0.0.1:3880/wxtz-api", adminToken: "" };
    const localRes = await tryAutoConnectOrRefreshSession();
    assert.equal(localRes.connected, true);
    assert.equal(localRes.method, "local_bootstrap");
    assert.ok(storage[SETTINGS_KEY].adminToken.startsWith("eyJ"));

    // 4. Auto-recovery from paused_captcha once Doudian tab has no blockingAlerts
    await pauseAutopilot("paused_captcha", { id: "captcha:online_post", kind: "captcha", severity: "critical", title: "滑块", detail: "滑块" });
    const rec = await tryAutoRecoverPausedState(undefined, { force: true, triggerSync: false });
    assert.equal(rec.recovered, true);
    assert.equal(getLiveState().phase, "idle");
    assert.equal(getLiveState().exceptions.some((e) => e.kind === "captcha"), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("32. [v0.4.1 Zero-Click Address Sync, Auto Switch Fix & Stale Exception Pruning]", async () => {
  const storage: Record<string, any> = {
    [SETTINGS_KEY]: {
      ...DEFAULT_COPILOT_SETTINGS,
      adminToken: "mock.jwt.token",
      adminTokenExpiresAt: Date.now() + 6 * 3_600_000,
      autopilotMode: "full_auto",
      enableAutoGuardFix: true,
    },
  };
  const syncedUsers: string[] = [];
  let autoMergeFixed = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.getCopilotStateSnapshot") {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          knownActiveExternalOrderIds: [],
          readyDispatchGroups: [],
          deferredDispatchCount: 0,
          autoReshipTasks: [],
          urgentCancelShipments: [],
          flagSyncTasks: [],
          pickupTrackingOrderIds: [],
          addressTodos: [{
            userId: "usr_w_new_1",
            weaverNo: "ZJ26888",
            doudianShopId: "D1",
            doudianAddressAlias: "D1-ZJ26888-周阿姨",
            doudianAddrSyncState: "pending_sync",
            smartFillLine: "D1-ZJ26888-周阿姨 13800001111 浙江省杭州市西湖区文三路88号",
          }],
        },
      }), { status: 200 });
    }
    if (req.action === "admin.syncWeaverDoudianAddress") {
      syncedUsers.push(req.payload.userId);
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
    }
    if (req.action === "admin.liveSafeStockPlan") {
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({
      storage,
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_SCRAPE_ONLINE_POST_PENDING") {
          return {
            rows: [],
            warnings: [],
            completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 },
          };
        }
        if (cmd.type === "P1_SCRAPE_ADDRESS_BOOK") {
          return {
            rows: [{
              rowKey: "rk_888",
              first5ColsText: "D1-ZJ26888-周阿姨 | 浙江省杭州市西湖区",
              fullRowText: "D1-ZJ26888-周阿姨 138****1111 浙江省杭州市西湖区",
              weaverNo: "ZJ26888",
              isDefaultAddress: false,
              isRemoteNoRecord: false,
              hasDeleteButton: true,
            }],
          };
        }
        if (cmd.type === "P1_SCRAPE_GOODS_STOCK") return { rows: [] };
        if (cmd.type === "P1_AUDIT_SHOP_SWITCHES") {
          return {
            autoMergeVisible: true,
            autoMergeEnabled: !autoMergeFixed,
            shipOriginText: "系统计算发货地",
            autoShipVisible: true,
            autoShipEnabled: autoMergeFixed,
            defaultReturnAddressText: "默认退货地址 无限天真售后仓",
          };
        }
        if (cmd.type === "P1_AUTO_FIX_SHOP_SWITCHES") {
          autoMergeFixed = true;
          return { fixed: ["合并寄件设置(已关)", "自动发货设置(已开)"] };
        }
        return {};
      },
    });
    resetStateStoreMemoryForTest();
    // Seed a stale resolved exception to verify auto-pruning
    await upsertException({
      id: "freight_over_limit:usr_stale_weaver",
      kind: "freight_over_limit",
      severity: "warn",
      title: "旧超运费",
      detail: "已发出",
      weaverId: "usr_stale_weaver",
    }, false);

    const syncRes = await runAutoOrderSync();
    assert.equal(syncRes.ok, true);
    assert.deepEqual(syncedUsers, ["usr_w_new_1"], "Must auto-mark newly saved unique weaver address as synced");
    assert.equal(getLiveState().exceptions.some((e) => e.id === "addr_todo:usr_w_new_1"), false);
    assert.equal(getLiveState().exceptions.some((e) => e.id === "freight_over_limit:usr_stale_weaver"), false);

    const auditRes = await runAutoAudit();
    assert.equal(auditRes.ok, true);
    assert.equal(autoMergeFixed, true, "Must auto-disable hazardous autoMerge switch");
    assert.equal(auditRes.violations, 0, "Zero violations after auto-fixing hazardous switch");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("33. [v0.4.2 Live Walkthrough Fixes] Auto-open Doudian tab, zero worker-tab leak, legacy migration & endpoint state isolation", async () => {
  // 1. ensureDoudianOpenOnSidepanelOpen covers all 4 browser tab topologies
  {
    const mkTabEnv = (initialTabs: Array<{ id: number; url: string; active: boolean }>) => {
      const tabs = new Map(initialTabs.map((t) => [t.id, { ...t }]));
      let nextId = 500;
      const storage: Record<string, any> = {};
      installMockChromeEnv({ storage });
      (globalThis as any).chrome.tabs = {
        query: async (q?: { active?: boolean; url?: string[] }) => {
          let list = [...tabs.values()];
          if (q?.active) list = list.filter((t) => t.active);
          if (q?.url?.some((u) => u.includes("fxg.jinritemai.com"))) list = list.filter((t) => t.url.startsWith("https://fxg.jinritemai.com/"));
          return list;
        },
        get: async (id: number) => {
          const t = tabs.get(id);
          if (!t) throw new Error("missing");
          return t;
        },
        update: async (id: number, patch: { url?: string; active?: boolean }) => {
          const t = tabs.get(id)!;
          if (patch.active) for (const other of tabs.values()) other.active = false;
          Object.assign(t, patch);
          return t;
        },
        create: async (opts: { url: string; active?: boolean }) => {
          if (opts.active) for (const other of tabs.values()) other.active = false;
          const t = { id: ++nextId, url: opts.url, active: Boolean(opts.active) };
          tabs.set(t.id, t);
          return t;
        },
      };
      resetStateStoreMemoryForTest();
      return tabs;
    };

    // Case A: Already on Doudian -> no-op
    const tabsA = mkTabEnv([{ id: 1, url: DOUDIAN_PAGE_URLS.address_list, active: true }]);
    const resA = await ensureDoudianOpenOnSidepanelOpen();
    assert.equal(resA.action, "already_on_doudian");
    assert.equal(tabsA.size, 1);

    // Case B: Active on Google, existing inactive online_post tab -> activate existing
    const tabsB = mkTabEnv([
      { id: 1, url: "https://www.google.com/", active: true },
      { id: 2, url: DOUDIAN_PAGE_URLS.goods_list, active: false },
      { id: 3, url: DOUDIAN_PAGE_URLS.online_post, active: false },
    ]);
    const resB = await ensureDoudianOpenOnSidepanelOpen();
    assert.equal(resB.action, "activated_existing");
    assert.equal(resB.tabId, 3);
    assert.equal(tabsB.get(3)!.active, true);
    assert.equal(tabsB.size, 3);

    // Case C: Active on blank newtab, no Doudian tab -> reuse blank tab
    const tabsC = mkTabEnv([{ id: 1, url: "chrome://newtab/", active: true }]);
    const resC = await ensureDoudianOpenOnSidepanelOpen();
    assert.equal(resC.action, "reused_blank_tab");
    assert.equal(tabsC.get(1)!.url, DOUDIAN_PAGE_URLS.online_post);
    assert.equal(tabsC.size, 1);

    // Case D: Active on non-blank non-Doudian, no Doudian tab -> create new active online_post tab
    const tabsD = mkTabEnv([{ id: 1, url: "https://example.com/docs", active: true }]);
    const resD = await ensureDoudianOpenOnSidepanelOpen();
    assert.equal(resD.action, "created_tab");
    assert.equal(tabsD.size, 2);
    assert.equal(tabsD.get(resD.tabId!)!.url, DOUDIAN_PAGE_URLS.online_post);
    assert.equal(tabsD.get(resD.tabId!)!.active, true);
  }

  // 2. Zero background worker-tab leak even when vanishedOrderIds + flags + addressTodos all run in one sync
  {
    const tabs = new Map<number, { id: number; url: string; active: boolean; status: string }>([
      [101, { id: 101, url: DOUDIAN_PAGE_URLS.online_post, active: true, status: "complete" }],
    ]);
    let nextTabId = 200;
    const storage: Record<string, any> = {
      [SETTINGS_KEY]: {
        ...DEFAULT_COPILOT_SETTINGS,
        adminToken: "mock.jwt.token",
        adminTokenExpiresAt: Date.now() + 6 * 3_600_000,
      },
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_u: any, init: any) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.action === "admin.getCopilotStateSnapshot") {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            knownActiveExternalOrderIds: ["6941000000000000801"],
            readyDispatchGroups: [],
            deferredDispatchCount: 0,
            autoReshipTasks: [],
            urgentCancelShipments: [],
            flagSyncTasks: [{ packageId: "pkg_1", externalOrderIds: ["6941000000000000802"], flagColor: "yellow" }],
            pickupTrackingOrderIds: [],
            addressTodos: [{
              userId: "usr_addr_1", weaverNo: "ZJ26111", doudianShopId: "D1",
              doudianAddressAlias: "D1-ZJ26111-林某", doudianAddrSyncState: "pending_sync",
              smartFillLine: "D1-ZJ26111-林某 13800001111 浙江省杭州市西湖区测试路1号",
            }],
          },
        }), { status: 200 });
      }
      if (req.action === "admin.previewDouyinCsv") return new Response(JSON.stringify({ ok: true, data: { valid: true, blockingErrors: [] } }), { status: 200 });
      return new Response(JSON.stringify({ ok: true, data: { createdPackages: 0, cancelledPreMake: 1, updatedCount: 1 } }), { status: 200 });
    }) as any;

    try {
      installMockChromeEnv({ storage });
      (globalThis as any).chrome.tabs = {
        query: async (q?: { active?: boolean }) => {
          const all = [...tabs.values()];
          return q?.active ? all.filter((t) => t.active) : all;
        },
        get: async (id: number) => {
          const t = tabs.get(id);
          if (!t) throw new Error("missing");
          return t;
        },
        create: async (opts: { url: string; active?: boolean }) => {
          const id = ++nextTabId;
          const t = { id, url: opts.url, active: Boolean(opts.active), status: "complete" };
          tabs.set(id, t);
          return t;
        },
        update: async (id: number, patch: { url?: string; active?: boolean }) => {
          const t = tabs.get(id)!;
          Object.assign(t, patch);
          return t;
        },
        sendMessage: async (_id: number, cmd: any) => {
          if (cmd.type === "COPILOT_PING") return { ok: true, data: { pageKind: "online_post" } };
          if (cmd.type === "COPILOT_WAIT_READY") return { ok: true, data: { ready: true } };
          if (cmd.type === "P0_SCRAPE_ONLINE_POST_PENDING") return { ok: true, data: { rows: [], warnings: [], completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 } } };
          if (cmd.type === "P0_SCRAPE_SHIPPED_WAYBILLS") return { ok: true, data: { rows: [] } };
          if (cmd.type === "P0_QUERY_AFTERSALES_BY_ORDERS") return { ok: true, data: { queried: true, rows: [{ externalOrderId: "6941000000000000801", refundStatus: "refunded", rawStatusText: "退款成功" }], completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: false, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 } } };
          if (cmd.type === "P1_APPLY_INTERNAL_FLAGS") return { ok: true, data: { applied: true, count: 1 } };
          if (cmd.type === "P1_SCRAPE_ADDRESS_BOOK") return { ok: true, data: { rows: [] } };
          return { ok: true, data: {} };
        },
        onUpdated: { addListener: () => {}, removeListener: () => {} },
      };
      resetStateStoreMemoryForTest();

      const res1 = await runAutoOrderSync();
      const res2 = await runAutoOrderSync();
      assert.equal(res1.ok, true);
      assert.equal(res2.ok, true);
      assert.equal(tabs.size, 2, "Must NEVER leak extra tabs across online_post + aftersale + flags + address_list");
      assert.equal(getLiveState().workerTabId, 201);
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // 3. Legacy schema migration (30m -> 3m) & endpoint change full state isolation
  {
    const storage: Record<string, any> = {
      [SETTINGS_KEY]: {
        endpointUrl: "http://127.0.0.1:3880/wxtz-api",
        adminToken: "old.local.jwt",
        deviceId: "dev_11112222",
        refreshToken: "wxtzrt_old_local_token_123456",
        orderSyncIntervalMin: 30,
      },
      [AUTOPILOT_STATE_KEY]: {
        exceptions: [{ id: "dispatch_blocked:seed", kind: "dispatch_blocked", severity: "warn", title: "种子异常", detail: "旧", createdAt: 1 }],
        liveRefundedOrderIds: ["6941000000000000999"],
        recentLogs: [{ ts: 1, level: "info", layer: "L0", text: "旧日志" }],
      },
    };
    installMockChromeEnv({ storage });
    resetStateStoreMemoryForTest();
    await saveDailyProgress({ ordersSyncedCount: 7, parcelsAt: Date.now() });

    const migrated = await loadSettings();
    assert.equal(migrated.orderSyncIntervalMin, 3, "Legacy 30m default must auto-migrate to 3m");
    assert.equal(migrated.settingsSchemaVersion, 2);

    const switched = await saveSettings({ endpointUrl: "https://gengduomi-d2gx44r3jda1fb1c4-1440904924.ap-shanghai.app.tcloudbase.com/wxtz-api" });
    assert.equal(switched.adminToken, "", "Switching endpoint must clear old backend JWT");
    assert.equal(switched.refreshToken, "", "Switching endpoint must clear old backend refresh token");
    assert.deepEqual(getLiveState().exceptions, [], "Switching endpoint must clear stale exceptions");
    assert.deepEqual(getLiveState().liveRefundedOrderIds, [], "Switching endpoint must clear stale refunded cache");
    assert.deepEqual(getLiveState().recentLogs, [], "Switching endpoint must clear stale logs");
    const freshDaily = await loadDailyProgress();
    assert.equal(freshDaily.ordersSyncedCount, 0);
    assert.equal(freshDaily.parcelsAt, undefined);
  }

  // 4. UI helper invariants, admin-bridge origin guard, and legacy backend friendly error
  assert.equal(formatEndpointShortLabel("http://127.0.0.1:3880/wxtz-api"), "本机联调后台");
  assert.equal(formatEndpointShortLabel("https://gengduomi-d2gx44r3jda1fb1c4-1440904924.ap-shanghai.app.tcloudbase.com/wxtz-api"), "正式云端后台");
  assert.equal(stripInternalErrorPrefix("AUTH_EXPIRED: 请先登录后台"), "请先登录后台");
  assert.equal(stripInternalErrorPrefix("[NOT_FOUND] 接口不存在"), "接口不存在");
  assert.equal(formatNextScheduleLabel("15:30", "09:30", Date.parse("2026-12-07T08:00:00+08:00")), "下次早盘 今日 09:30");
  assert.equal(formatNextScheduleLabel("15:30", "09:30", Date.parse("2026-12-07T11:00:00+08:00")), "下次发件 今日 15:30");
  assert.equal(formatNextScheduleLabel("15:30", "09:30", Date.parse("2026-12-07T17:15:00+08:00")), "下次定时 明日 09:30");

  assert.equal(isAllowedAdminBridgeTabUrl("https://gengduomi-d2gx44r3jda1fb1c4-1440904924.tcloudbaseapp.com/admin/index.html"), true);
  assert.equal(isAllowedAdminBridgeTabUrl("http://127.0.0.1:3880/"), true);
  assert.equal(isAllowedAdminBridgeTabUrl("https://fxg.jinritemai.com/ffa/morder/logistics/online-post"), false);
  assert.equal(isAllowedAdminBridgeTabUrl("https://evil.example.com/admin"), false);

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ok: false, code: "NOT_FOUND", message: "Unknown cloud action: admin.refreshSession" }), { status: 404 })) as any;
  try {
    await assert.rejects(
      () => invokeWxtzApi("https://api.example.com/wxtz-api", "", "admin.refreshSession", {}),
      /云端后台版本过旧.*重新部署 wxtz-api/,
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "manifest.json"), "utf8"));
  assert.equal(manifest.version, "0.4.8");
  assert.ok(manifest.permissions.includes("clipboardRead"), "Must declare clipboardRead so fallback paste works");
  assert.ok(manifest.content_scripts.some((c: { js: string[] }) => c.js.includes("adminBridge.js")));

  // 5. Custom Chinese weaver alias strict boundary matching (猫三的小花园 / 熊妈妈) without prefix collision
  assert.equal(matchesWeaverAddressOption("猫三的小花园 13800138000 浙江省杭州市富阳区", "猫三的小花园"), true);
  assert.equal(matchesWeaverAddressOption("猫三的小花园分店 13800138000 浙江省杭州市", "猫三的小花园"), false);
  assert.equal(matchesWeaverAddressOption("熊妈妈 13800138000 浙江省杭州市", "熊妈"), false);
  assert.equal(matchesWeaverAddressOption("D1-ZJ261080-张某 13800001111", "ZJ26108"), false);
  assert.equal(matchesWeaverAddressOption("D1-ZJ26108-林织巧 13800001111", "ZJ26108"), true);
  const aliasGate = evaluateFourDispatchGates(mkGateInput({
    weaverNo: "猫三的小花园",
    matchedAddressOptions: ["猫三的小花园 13800138000 浙江省杭州市富阳区"],
    selectedAddressText: "猫三的小花园 13800138000 浙江省杭州市富阳区",
  }));
  assert.equal(aliasGate.allGreen, true);
  assert.equal(aliasGate.gates[1]!.passed, true);
});

test("34. [v0.4.5-0.4.8 Live Shipping E2E Fixes] 取消寄件 button guard, 5-digit hotline, cold-start lock heal, CloudBase adminToken body & tab timeout", async () => {
  // 1. Active 待揽收 row containing the `取消寄件` action button in the 操作 column must NEVER be misclassified as cancelled!
  const activePendingPickupRow =
    "79215305698271 中通快递(常用) | 待揽收 快递员：王真, 18827148355 网点电话: 95311 物流商专线: 95311 | 1.00 kg | 熊* 浙江省杭州市临安区 | 6932132669549019084 | 打印面单 取消寄件";
  assert.equal(isCancelledShippedWaybillText(activePendingPickupRow), false, "Action button 取消寄件 must not discard live 待揽收 waybills");
  assert.equal(isCancelledShippedWaybillText("321510017570620 韵达快递 | 商家取消 取消原因：不想寄 | 6932132695728619468"), true);
  assert.equal(isCancelledShippedWaybillText("321510017570620 韵达快递 | 已取消寄件 | 6932132695728619468"), true);

  // 2. Courier meta extracts name, mobile & 5-digit station hotline (95311)
  const meta = extractCourierMetaFromShippedRowText(activePendingPickupRow);
  assert.equal(meta.courierName, "王真");
  assert.equal(meta.courierPhone, "18827148355");
  assert.equal(meta.stationPhone, "95311");

  // 3. CloudBase function_v2 dual auth: sends BOTH Authorization header AND body.adminToken
  const origFetch = globalThis.fetch;
  let capturedBody: any = null;
  let capturedAuthHeader = "";
  globalThis.fetch = (async (_url: any, init: any) => {
    capturedAuthHeader = String(init?.headers?.Authorization ?? "");
    capturedBody = JSON.parse(String(init?.body ?? "{}"));
    return new Response(JSON.stringify({ ok: true, data: { groups: [] } }), { status: 200 });
  }) as any;
  try {
    await invokeWxtzApi("https://api.example.com/wxtz-api", "tok_v2_test", "admin.listDoudianDispatchQueue", { doudianShopId: "D1" });
    assert.equal(capturedAuthHeader, "Bearer tok_v2_test");
    assert.equal(capturedBody.adminToken, "tok_v2_test");
  } finally {
    globalThis.fetch = origFetch;
  }

  // 4. Cold-start MV3 SW hydration unconditionally self-heals orphaned `running: true` transient task even when leaseUntilMs is still in future
  const storage: Record<string, any> = {
    [AUTOPILOT_STATE_KEY]: {
      swVersion: "0.4.8",
      running: true,
      phase: "sync_orders",
      currentTaskText: "正在「在线寄件」单页执行差值对账…",
      leaseUntilMs: Date.now() + 80_000,
      waveTotalWeavers: 0,
      waveCompletedWeavers: 0,
      waveSkippedWeavers: 0,
      consecutiveFailures: 0,
      pendingConfirm: null,
      exceptions: [],
      recentLogs: [],
      liveRefundedOrderIds: [],
    },
  };
  installMockChromeEnv({ storage });
  resetStateStoreMemoryForTest();
  const hydrated = await ensureHydrated();
  assert.equal(hydrated.running, false, "Cold-start SW must clear orphaned running=true even with unexpired leaseUntilMs");
  assert.equal(hydrated.phase, "idle");
  assert.equal(hydrated.leaseUntilMs, undefined);

  // 5. sendTabCommandToId rejects cleanly on timeout instead of deadlocking activeWorkflowLock forever
  const prevSend = (globalThis as any).chrome.tabs.sendMessage;
  (globalThis as any).chrome.tabs.sendMessage = () => new Promise(() => {});
  try {
    await assert.rejects(() => sendTabCommandToId(101, { type: "COPILOT_PING" }, 40), /页面指令超时/);
  } finally {
    (globalThis as any).chrome.tabs.sendMessage = prevSend;
  }

  // 6. Source invariants: rc-select aria mirror filtering, nested container virtual scroll & active-only weaver KPI
  const onlinePostSrc = fs.readFileSync(path.join(PKG_DIR, "src/content/onlinePost.ts"), "utf8");
  const domPrimSrc = fs.readFileSync(path.join(PKG_DIR, "src/content/domPrimitives.ts"), "utf8");
  const cockpitSrc = fs.readFileSync(path.join(PKG_DIR, "src/sidepanel/renderCockpit.ts"), "utf8");
  assert.match(onlinePostSrc, /SENDER_ADDR_ROW_RE/, "onlinePost must filter sender address options against unrelated selects");
  assert.match(onlinePostSrc, /colAction\s*>=\s*0/, "handleScrapeShippedWaybills must exclude 操作 column from cancellation regex");
  assert.match(domPrimSrc, /collectScrollableTableContainers/, "walkWindowVirtualTable must scroll Doudian nested Garfish containers");
  assert.match(cockpitSrc, /activeGroups\.length/, "metricPending must count only weavers with remaining unscheduled packages");
});

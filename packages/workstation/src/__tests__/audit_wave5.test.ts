import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  COLLECTIONS,
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  evaluatePageCaptureOverflow,
  type DoudianDispatchGroupItem,
  type DoudianListingDraftSpec,
  type ShipmentDoc,
} from "@wxtz/shared";
import { InMemoryDb, createMockExternalPorts, dispatchCloudAction, signAdminJwt } from "@wxtz/cloud";
import { parseSpreadsheetBytes } from "../../../admin/src/douyinCsvParse.js";
import { seedDevBaseline } from "../../../../scripts/dev/seed.ts";
import { startDoudianDigitalTwin } from "../../../../scripts/sim/doudianDigitalTwin.ts";
import {
  DoudianEgoCdpDriver,
  DoudianOpenApiDriver,
  DoudianOutboundLimiter,
  RiskForensicsStore,
  SalesChannelAdapter,
  WorkstationAutopilotEngine,
  WorkstationTaskQueue,
  assertLiveDoudianWriteAllowed,
  assertValidAftersaleCapture,
  classifyFrontierPayloadEvents,
  classifyTaskError,
  createHttpDoudianOpenApiTransport,
  createWorkstationServer,
  evaluateCancelPickupAfterState,
  extractCaptureItemTimeBounds,
  filterActiveShippedWaybillTexts,
  generateStockUpdateXlsx,
  harvestTrackingNumbersFromJson,
  isAllowedCloudEndpointUrl,
  isAllowedWorkstationOrigin,
  loadDispatchCheckpoints,
  loadEffectiveLocators,
  loadWorkstationState,
  matchesExactSkuToken,
  parseDoudianAftersaleListJson,
  parseDoudianOrderSearchListJson,
  parseDoudianParcelCenterJson,
  parseDoudianShippingBillJson,
  redactSensitiveText,
  runDispatchWaveWriter,
  runProductCloneWriter,
  runStockDrawerSyncWriter,
  sanitizeDoudianUrlPath,
  saveWorkstationState,
  upsertDispatchCheckpoint,
  verifyOnlinePostSnapshotsBeforeSubmit,
  type EgoBrowserTransport,
  type WorkstationCloudClient,
} from "../index.ts";

const SECRET = "wxtz-wave5-test-secret-2026-min32";
const BANK_KEY = "wxtz-wave5-bank-key-2026-min32";

function makeCloudClient(db: InMemoryDb, now: number): WorkstationCloudClient {
  const ports = createMockExternalPorts();
  const adminToken = signAdminJwt({ sub: "usr_admin_w5", role: "admin", exp: now + 3_600_000 }, SECRET);
  return {
    async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      const res = await dispatchCloudAction(
        { db, ports, adminJwtSecret: SECRET, adminToken, bankCryptoSecret: BANK_KEY, nowUtcMs: now },
        action,
        payload,
      );
      if (!res.ok) throw new Error(`[${res.code}] ${res.message}`);
      return res.data as T;
    },
  };
}

function makeGoodSnap(orderIds: string[], weaverNo = "ZJ26108", carrier = "极兔速递") {
  return {
    selectedOrderIds: [...orderIds],
    matchedAddressOptions: [`D1-${weaverNo}-林姨 浙江省杭州市`],
    duplicateAddressDetected: false,
    verifiedUniqueAddressCount: 1,
    selectedAddressText: `D1-${weaverNo}-林姨 浙江省杭州市`,
    selectedCarrierText: carrier,
    estimatedFreightFen: 420,
    perPackageFreightFen: orderIds.map(() => 420),
    blockingAlerts: [],
    rowRefundedOrderIds: [],
  };
}

function makeBaseTransport(overrides: Partial<EgoBrowserTransport> = {}): EgoBrowserTransport {
  return {
    async capturePassiveJson({ pageUrl }) {
      if (pageUrl.includes("aftersale")) {
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { data: { items: [] } } }],
        };
      }
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
    },
    async executeCloneListing() {
      throw new Error("unused");
    },
    async executeStockDrawerUpdate({ skuCode, targetStock }) {
      return { ok: true, skuCode, readbackStock: targetStock };
    },
    async executeOnlinePostGroup({ input }) {
      const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递");
      return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: true, capturedTrackingNos: ["YD100000001"] };
    },
    async executeAddressModalPrefill() {
      return { ok: true, readyForSmsInput: true };
    },
    ...overrides,
  };
}

// ============================================================================
// S-01: Multi-SKU child order ID + parentExternalOrderId across orders, aftersales & parcels
// ============================================================================
test("S-01: Multi-SKU order emits parentExternalOrderId and aftersale/parcel parsers prioritize child order IDs", () => {
  const parentId = "6948123456789010000";
  const child1 = "6948123456789010001";
  const child2 = "6948123456789010002";

  const parsedOrders = parseDoudianOrderSearchListJson({
    data: [
      {
        shop_order_id: parentId,
        order_status: 2,
        pay_amount: 11600,
        product_item: [
          { sku_order_id: child1, merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
          { sku_order_id: child2, merchant_sku_code: "TZ-PAPA-01", combo_num: 1, pay_amount: 5800 },
        ],
      },
      {
        shop_order_id: "6948123456789020000",
        order_status: 2,
        pay_amount: 11600,
        product_item: [
          { merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
          { merchant_sku_code: "TZ-PAPA-01", combo_num: 1, pay_amount: 5800 },
        ],
      },
    ],
  });

  assert.equal(parsedOrders.rows.length, 4);
  assert.equal(parsedOrders.rows[0]!.externalOrderId, child1);
  assert.equal(parsedOrders.rows[0]!.parentExternalOrderId, parentId);
  assert.equal(parsedOrders.rows[1]!.externalOrderId, child2);
  assert.equal(parsedOrders.rows[1]!.parentExternalOrderId, parentId);
  // Synthetic fallback child IDs still carry parentExternalOrderId
  assert.equal(parsedOrders.rows[2]!.externalOrderId, "6948123456789020000_1");
  assert.equal(parsedOrders.rows[2]!.parentExternalOrderId, "6948123456789020000");
  assert.equal(parsedOrders.rows[3]!.externalOrderId, "6948123456789020000_2");
  assert.equal(parsedOrders.rows[3]!.parentExternalOrderId, "6948123456789020000");

  // Aftersale parser prioritizes child sku_order_id over parent shop_order_id
  const parsedAfter = parseDoudianAftersaleListJson({
    data: {
      items: [
        {
          after_sale_info: { after_sale_status_desc: "退款中" },
          order_info: { shop_order_id: parentId, sku_order_id: child1 },
        },
      ],
    },
  });
  assert.equal(parsedAfter.rows.length, 1);
  assert.equal(parsedAfter.rows[0]!.externalOrderId, child1);
  assert.equal(parsedAfter.rows[0]!.parentExternalOrderId, parentId);

  // Parcel center parser prioritizes child sku_order_id / nested skuOrderList over parent shop_order_id
  const parsedParcels = parseDoudianParcelCenterJson({
    data: {
      list: [
        {
          trackNo: "ZT88800112233",
          express: "zhongtong",
          collectTime: 1764210000,
          orderList: [{ shop_order_id: parentId, sku_order_id: child2 }],
        },
        {
          trackNo: "YD88800112244",
          express: "yunda",
          collectTime: 1764210000,
          orderList: [{ shop_order_id: parentId, skuOrderList: [{ sku_order_id: child1 }] }],
        },
      ],
    },
  });
  assert.equal(parsedParcels.logisticsRows.length, 2);
  assert.equal(parsedParcels.logisticsRows[0]!.externalOrderId, child2);
  assert.equal(parsedParcels.logisticsRows[0]!.parentExternalOrderId, parentId);
  assert.equal(parsedParcels.logisticsRows[1]!.externalOrderId, child1);
  assert.equal(parsedParcels.logisticsRows[1]!.parentExternalOrderId, parentId);
});

// ============================================================================
// S-04: Aftersale status 27 -> refunding, active overrides closed on same page, XHR Fail-Closed
// ============================================================================
test("S-04: Status 27 maps to refunding, active refund strips closedOrderIds on same page, and XHR errors/truncation Fail-Closed", async () => {
  const parsed = parseDoudianAftersaleListJson({
    data: {
      items: [
        { after_sale_info: { after_sale_status: 27 }, order_info: { shop_order_id: "6948000000000000027" } },
        // Same order has an older closed record AND an active refund record on the same page
        { after_sale_info: { after_sale_status: 28 }, order_info: { shop_order_id: "6948000000000000099" } },
        { after_sale_info: { after_sale_status: 6 }, order_info: { shop_order_id: "6948000000000000099" } },
        { after_sale_info: { after_sale_status: 28 }, order_info: { shop_order_id: "6948000000000000100" } },
      ],
    },
  });
  const s27 = parsed.rows.find((r) => r.externalOrderId === "6948000000000000027");
  assert.equal(s27?.refundStatus, "refunding", "status 27 (merchant rejected, buyer can modify/escalate) MUST stay refunding");
  assert.ok(!parsed.closedOrderIds?.includes("6948000000000000027"));
  assert.ok(!parsed.closedOrderIds?.includes("6948000000000000099"), "active refund must remove orderId from closedOrderIds");
  assert.deepEqual(parsed.closedOrderIds, ["6948000000000000100"]);

  // XHR Fail-Closed cases in pullOrdersAndAftersales & executeDispatchWave
  const failCases: Array<{ name: string; cap: { responses: Array<{ url: string; status: number; body: unknown }>; truncated?: boolean } }> = [
    { name: "0 responses (timeout)", cap: { responses: [] } },
    { name: "HTTP 429 rate-limit", cap: { responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 429, body: { err_no: 429, msg: "rate limit" } }] } },
    { name: "HTTP 200 error JSON", cap: { responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { err_no: 10001, msg: "系统繁忙" } }] } },
    { name: "truncated flag true", cap: { responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { data: { items: [], total: 0 } } }], truncated: true } },
    { name: "accCount < maxTotal", cap: { responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { data: { items: [{ after_sale_info: { after_sale_status: 28 }, order_info: { shop_order_id: "6948000000000000101" } }], total: 5 } } }] } },
  ];

  for (const fc of failCases) {
    let commitCalled = false;
    let dispatchCalled = false;
    const cloud: WorkstationCloudClient = {
      async invoke<T = unknown>(action: string): Promise<T> {
        if (action === "admin.commitDouyinCsv") commitCalled = true;
        if (action === "admin.listDoudianDispatchQueue") dispatchCalled = true;
        return {} as T;
      },
    };
    const driver = new DoudianEgoCdpDriver({
      cloud,
      transport: makeBaseTransport({
        async capturePassiveJson({ pageUrl }) {
          if (pageUrl.includes("aftersale")) {
            return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, ...fc.cap };
          }
          return {
            pageUrl,
            finalUrl: pageUrl,
            authRedirected: false,
            captchaDetected: false,
            responses: [{ url: "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: { data: [] } }],
          };
        },
      }),
    });

    await assert.rejects(() => driver.pullOrdersAndAftersales(), /Fail-Closed/, `pullOrdersAndAftersales must Fail-Closed on ${fc.name}`);
    assert.equal(commitCalled, false, `commitDouyinCsv must NOT run on ${fc.name}`);

    await assert.rejects(() => driver.executeDispatchWave({ mode: "full_auto" }), /Fail-Closed/, `executeDispatchWave must Fail-Closed on ${fc.name}`);
    assert.equal(dispatchCalled, false, `dispatch must NOT proceed on ${fc.name}`);
  }
});

// ============================================================================
// S-07: Canonical carrier normalization (`jtexpress`) & never drop submitted waybills
// ============================================================================
test("S-07: Canonical Node 5-gate accepts jtexpress consistently and dispatchWriter NEVER drops captured waybills when submitted===true", async () => {
  const input = {
    weaverId: "usr_w1",
    weaverNo: "ZJ26108",
    doudianAddressAlias: "D1-ZJ26108-林姨",
    targetOrderIds: ["6948123456789012345"],
    primaryCarrier: "极兔速递",
    fallbackCarrier: "中通快递",
    maxFreightFen: 600,
    knownRefundedOrderIds: [],
    mode: "full_auto" as const,
  };
  const snap = makeGoodSnap(["6948123456789012345"], "ZJ26108", "极兔速递");
  assert.equal(verifyOnlinePostSnapshotsBeforeSubmit(input, snap, snap).passed, true);

  // Blocked carrier `jtexpress` MUST block `极兔速递` cleanly using canonical @wxtz/shared code
  const blockedVerdict = verifyOnlinePostSnapshotsBeforeSubmit(
    { ...input, blockedCarriers: ["jtexpress"] },
    snap,
    snap,
  );
  assert.equal(blockedVerdict.passed, false);

  // If submit WAS clicked (`exec.submitted === true`) even with a post-submit warning/gate mismatch,
  // dispatchWriter MUST keep outcome === "submitted", preserve waybills, and upload them!
  const uploaded: Array<{ externalOrderId: string; trackingNo: string }> = [];
  const group: DoudianDispatchGroupItem = {
    weaverId: "usr_w1",
    weaverNo: "ZJ26108",
    doudianShopId: "D1",
    doudianAddressAlias: "D1-ZJ26108-林姨",
    doudianAddrSyncState: "synced",
    packageCount: 1,
    pickupScheduledCount: 0,
    unscheduledPackageCount: 1,
    riskLevel: "single",
    commaOrderIds: "6948123456789012345",
    unscheduledCommaOrderIds: "6948123456789012345",
    packages: [{ packageId: "pkg_1", externalOrderIds: ["6948123456789012345"], skuSummary: "sasa", buyerCity: "杭州" }],
  };

  const cloud: WorkstationCloudClient = {
    async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      if (action === "admin.listDoudianDispatchQueue") return { groups: [group] } as unknown as T;
      if (action === "admin.importDouyinLogistics") {
        uploaded.push(...(payload.rows as Array<{ externalOrderId: string; trackingNo: string }>));
        return { pickupScheduledUpdated: 1 } as unknown as T;
      }
      return {} as T;
    },
  };

  const driver = new DoudianEgoCdpDriver({
    cloud,
    transport: makeBaseTransport({
      async executeOnlinePostGroup({ input: inp }) {
        const warnSnap = { ...makeGoodSnap(inp.targetOrderIds, inp.weaverNo, "顺丰速运"), estimatedFreightFen: 750, perPackageFreightFen: [750] };
        return {
          ok: true,
          firstSnapshot: warnSnap,
          secondSnapshot: warnSnap,
          submitted: true,
          capturedTrackingNos: ["JT555000111222"],
          error: "发后提示：轻微延迟",
        };
      },
    }),
  });

  const wave = await driver.executeDispatchWave({ mode: "full_auto" });
  assert.equal(wave.dispatchedWeavers, 1);
  assert.equal(wave.capturedWaybills, 1);
  assert.equal(wave.details?.[0]?.outcome, "submitted", "submitted weaver MUST NOT be rewritten to blocked");
  assert.deepEqual(wave.details?.[0]?.trackingNos, ["JT555000111222"]);
  assert.match(wave.details?.[0]?.reason ?? "", /发后校验告警|轻微延迟/);
  assert.deepEqual(uploaded, [{ externalOrderId: "6948123456789012345", trackingNo: "JT555000111222" }]);
});

// ============================================================================
// S-08: Per-weaver atomic WAL checkpoint + immediate per-weaver waybill upload + crash recovery reconcile
// ============================================================================
test("S-08: Per-weaver atomic WAL checkpoint flushes waybill immediately before weaver 2 crashes and crash recovery reconciles before re-shipping", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-s08-"));
  const walPath = path.join(tmpDir, "dispatch-wal.json");
  const queuePath = path.join(tmpDir, "queue.json");

  try {
    const events: string[] = [];
    const groups: DoudianDispatchGroupItem[] = [
      {
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        doudianShopId: "D1",
        doudianAddressAlias: "D1-ZJ26101-甲",
        doudianAddrSyncState: "synced",
        packageCount: 1,
        pickupScheduledCount: 0,
        unscheduledPackageCount: 1,
        riskLevel: "single",
        commaOrderIds: "6948111111111111111",
        unscheduledCommaOrderIds: "6948111111111111111",
        packages: [{ packageId: "pkg_1", externalOrderIds: ["6948111111111111111"], skuSummary: "sasa", buyerCity: "杭州" }],
      },
      {
        weaverId: "usr_w2",
        weaverNo: "ZJ26102",
        doudianShopId: "D1",
        doudianAddressAlias: "D1-ZJ26102-乙",
        doudianAddrSyncState: "synced",
        packageCount: 1,
        pickupScheduledCount: 0,
        unscheduledPackageCount: 1,
        riskLevel: "single",
        commaOrderIds: "6948222222222222222",
        unscheduledCommaOrderIds: "6948222222222222222",
        packages: [{ packageId: "pkg_2", externalOrderIds: ["6948222222222222222"], skuSummary: "papa", buyerCity: "苏州" }],
      },
    ];

    const uploadedTracks: Array<{ externalOrderId: string; trackingNo: string }> = [];
    const cloud: WorkstationCloudClient = {
      async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
        events.push(`cloud:${action}`);
        if (action === "admin.listDoudianDispatchQueue") return { groups } as unknown as T;
        if (action === "admin.importDouyinLogistics") {
          uploadedTracks.push(...(payload.rows as Array<{ externalOrderId: string; trackingNo: string }>));
          return { pickupScheduledUpdated: 1 } as unknown as T;
        }
        return {} as T;
      },
    };

    const driver = new DoudianEgoCdpDriver({
      cloud,
      dispatchCheckpointPath: walPath,
      transport: makeBaseTransport({
        async executeOnlinePostGroup({ input }) {
          events.push(`submit:${input.weaverId}`);
          // Verify WAL checkpoint is ALREADY "submitting" on disk before submit runs!
          const walNow = loadDispatchCheckpoints(walPath).find((c) => c.weaverId === input.weaverId);
          assert.equal(walNow?.status, "submitting", "WAL checkpoint must be persisted as submitting before click");
          if (input.weaverId === "usr_w2") {
            throw new Error("CRASH_MID_WEAVER_2");
          }
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递");
          return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: true, capturedTrackingNos: ["YD111000999"] };
        },
      }),
    });

    await assert.rejects(() => driver.executeDispatchWave({ mode: "full_auto" }), /CRASH_MID_WEAVER_2/);

    // Weaver 1's waybill MUST have been uploaded BEFORE weaver 2 even started!
    assert.deepEqual(uploadedTracks, [{ externalOrderId: "6948111111111111111", trackingNo: "YD111000999" }]);
    const idxImport = events.indexOf("cloud:admin.importDouyinLogistics");
    const idxW2 = events.indexOf("submit:usr_w2");
    assert.ok(idxImport > 0 && idxImport < idxW2, "weaver 1 waybill must be uploaded before weaver 2 submits");

    const cps = loadDispatchCheckpoints(walPath);
    assert.equal(cps.find((c) => c.weaverId === "usr_w1")?.status, "submitted");
    assert.equal(cps.find((c) => c.weaverId === "usr_w2")?.status, "submitting");

    // Simulate process restart with a `running` dispatch task on disk while weaver 2 checkpoint is `submitting`
    fs.writeFileSync(
      queuePath,
      JSON.stringify({
        breakerState: "closed",
        tasks: [
          {
            id: "tsk_disp_crash",
            kind: "dispatch",
            idempotencyKey: "disp_wave_crash",
            payload: { mode: "full_auto" },
            status: "running",
            attempts: 1,
            maxAttempts: 3,
            createdAt: Date.now() - 5000,
            updatedAt: Date.now() - 5000,
          },
        ],
      }),
      "utf8",
    );

    const recoveredPayloads: Array<Record<string, unknown>> = [];
    const qRecovered = new WorkstationTaskQueue({
      queuePath,
      dispatchCheckpointPath: walPath,
      executor: async (task) => {
        recoveredPayloads.push(task.payload);
        return { ok: true };
      },
    });
    const recoveredTask = qRecovered.getSnapshot().tasks[0]!;
    assert.equal(recoveredTask.requiresReconcileBeforeRetry, true);
    assert.equal(recoveredTask.payload.reconcileBeforeDispatch, true);

    // Executing dispatch wave after recovery MUST capture parcelCenter & import before querying dispatch queue!
    const recoveryOrder: string[] = [];
    const driverAfterCrash = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walPath,
      cloud: {
        async invoke<T = unknown>(action: string): Promise<T> {
          recoveryOrder.push(`cloud:${action}`);
          if (action === "admin.listDoudianDispatchQueue") return { groups: [] } as unknown as T;
          return {} as T;
        },
      },
      transport: makeBaseTransport({
        async capturePassiveJson({ pageUrl }) {
          if (pageUrl.includes("parcelCenter")) {
            recoveryOrder.push("browser:parcelCenter");
            return {
              pageUrl,
              finalUrl: pageUrl,
              authRedirected: false,
              captchaDetected: false,
              responses: [
                {
                  url: "https://fxg.jinritemai.com/shopuser/power/getPackageList",
                  status: 200,
                  body: { data: { list: [{ trackNo: "YD222000888", express: "yunda", collectTime: 0, orderList: ["6948222222222222222"] }] } },
                },
              ],
            };
          }
          return {
            pageUrl,
            finalUrl: pageUrl,
            authRedirected: false,
            captchaDetected: false,
            responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { data: { items: [] } } }],
          };
        },
      }),
    });

    await driverAfterCrash.executeDispatchWave({ mode: "full_auto" });
    assert.equal(recoveryOrder[0], "browser:parcelCenter", "crash recovery MUST reconcile parcelCenter first");
    assert.equal(recoveryOrder[1], "cloud:admin.importDouyinLogistics");
    assert.ok(recoveryOrder.indexOf("cloud:admin.listDoudianDispatchQueue") > 1);
    assert.equal(loadDispatchCheckpoints(walPath).some((c) => c.status === "submitting"), false);
    qRecovered.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// S-09: Wire abortRequested emergency stop + urgentOnly & weaverIds dispatch filter
// ============================================================================
test("S-09: stop() halts mid-wave dispatch & stock sync immediately, and urgentOnly / weaverIds filter dispatches only matching weavers", async () => {
  const now = Date.now();
  const groups: DoudianDispatchGroupItem[] = [
    {
      weaverId: "usr_urgent",
      weaverNo: "ZJ26201",
      doudianShopId: "D1",
      doudianAddressAlias: "D1-ZJ26201-急",
      doudianAddrSyncState: "synced",
      preferJdUrgentRelay: true,
      earliestDeadlineAt: now + 2 * 3600_000,
      packageCount: 1,
      pickupScheduledCount: 0,
      unscheduledPackageCount: 1,
      riskLevel: "single",
      commaOrderIds: "6948333333333333331",
      unscheduledCommaOrderIds: "6948333333333333331",
      packages: [{ packageId: "pkg_u", externalOrderIds: ["6948333333333333331"], skuSummary: "sasa", buyerCity: "杭州" }],
    },
    {
      weaverId: "usr_normal",
      weaverNo: "ZJ26202",
      doudianShopId: "D1",
      doudianAddressAlias: "D1-ZJ26202-常",
      doudianAddrSyncState: "synced",
      earliestDeadlineAt: now + 72 * 3600_000,
      packageCount: 1,
      pickupScheduledCount: 0,
      unscheduledPackageCount: 1,
      riskLevel: "single",
      commaOrderIds: "6948333333333333332",
      unscheduledCommaOrderIds: "6948333333333333332",
      packages: [{ packageId: "pkg_n", externalOrderIds: ["6948333333333333332"], skuSummary: "papa", buyerCity: "宁波" }],
    },
  ];

  // 1) urgentOnly via HTTP POST /api/workstation/dispatch dispatches ONLY usr_urgent
  const dispatchedIds: string[] = [];
  const ws = createWorkstationServer({
    statePath: null,
    queuePath: null,
    cloudClient: {
      async invoke<T = unknown>(action: string): Promise<T> {
        if (action === "admin.listDoudianDispatchQueue") return { groups } as unknown as T;
        return {} as T;
      },
    },
    transport: makeBaseTransport({
      async executeOnlinePostGroup({ input }) {
        dispatchedIds.push(input.weaverId);
        const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递");
        return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: true, capturedTrackingNos: [`YD_${input.weaverNo}`] };
      },
    }),
  });
  await new Promise<void>((resolve) => ws.server.listen(0, "127.0.0.1", resolve));
  const port = (ws.server.address() as net.AddressInfo).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/workstation/dispatch`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workstation-Token": ws.workstationToken },
      body: JSON.stringify({ mode: "full_auto", urgentOnly: true }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(dispatchedIds, ["usr_urgent"], "urgentOnly must dispatch ONLY urgent weavers");

    // 2) weaverIds filter dispatches ONLY specified weavers
    dispatchedIds.length = 0;
    const res2 = await fetch(`http://127.0.0.1:${port}/api/workstation/dispatch`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workstation-Token": ws.workstationToken },
      body: JSON.stringify({ mode: "full_auto", weaverIds: ["usr_normal"] }),
    });
    assert.equal(res2.status, 200);
    assert.deepEqual(dispatchedIds, ["usr_normal"]);
  } finally {
    ws.closeTransport();
    ws.wsHub.closeAll();
    await new Promise<void>((resolve) => ws.server.close(() => resolve()));
  }

  // 3) Emergency stop() aborts mid-wave BEFORE weaver 2 starts, keeping weaver 1's uploaded waybill
  const uploaded: string[] = [];
  let stopFn: (() => void) | undefined;
  const wsAbort = createWorkstationServer({
    statePath: null,
    queuePath: null,
    cloudClient: {
      async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
        if (action === "admin.listDoudianDispatchQueue") return { groups } as unknown as T;
        if (action === "admin.importDouyinLogistics") {
          for (const r of payload.rows as Array<{ trackingNo: string }>) uploaded.push(r.trackingNo);
        }
        return {} as T;
      },
    },
    transport: makeBaseTransport({
      async executeOnlinePostGroup({ input }) {
        const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递");
        if (input.weaverId === "usr_urgent") stopFn?.(); // Trigger engine.stop() during weaver 1
        return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: true, capturedTrackingNos: [`YD_${input.weaverNo}`] };
      },
    }),
  });
  stopFn = () => wsAbort.engine.stop();
  try {
    const waveRes = await wsAbort.engine.executeDispatchWave({ mode: "full_auto" });
    assert.equal(waveRes.dispatchedWeavers, 1, "emergency stop must prevent weaver 2 from starting");
    assert.deepEqual(uploaded, ["YD_ZJ26201"], "weaver 1's waybill must already be flushed");
  } finally {
    wsAbort.closeTransport();
    wsAbort.wsHub.closeAll();
  }

  // 4) Stock drawer writer also respects shouldAbort between SKUs
  let abortStock = false;
  const touchedSkus: string[] = [];
  const stockRes = await runStockDrawerSyncWriter(
    [
      { skuCode: "TZ-SASA-01", currentShelfStock: 20, targetStock: 5 },
      { skuCode: "TZ-PAPA-01", currentShelfStock: 20, targetStock: 5 },
    ],
    {
      locators: loadEffectiveLocators(),
      currentProducts: [],
      shouldAbort: () => abortStock,
      transport: makeBaseTransport({
        async executeStockDrawerUpdate({ skuCode, targetStock }) {
          touchedSkus.push(skuCode);
          abortStock = true;
          return { ok: true, skuCode, readbackStock: targetStock };
        },
      }),
    },
  );
  assert.deepEqual(touchedSkus, ["TZ-SASA-01"]);
  assert.equal(stockRes.updated, 1);
});

// ============================================================================
// S-10: Strict harvestTrackingNumbersFromJson, cancelled shipped row filter & cancelOnlinePostPickup skeleton guard
// ============================================================================
test("S-10: Waybill harvester ignores unrelated numeric/timestamp arrays, filters cancelled rows, and rejects cancel during loading skeleton", () => {
  const harvested = harvestTrackingNumbersFromJson(
    {
      timestamps: ["1764200000123", "1764200000456"],
      product_ids: ["3858030749064233873"],
      phone_list: ["13812345678"],
      data: {
        order_id: "6948123456789012345",
        waybill_no: "YT758000111222",
        nested: { tracking_no: "SF102030405060", unrelated_ids: ["99887766554433"] },
      },
    },
    ["6948123456789012345"],
  );
  assert.deepEqual(harvested.sort(), ["SF102030405060", "YT758000111222"]);

  // Cancelled rows filtered out in 已寄件 fallback
  const activeRows = filterActiveShippedWaybillTexts([
    "订单 6948111 运单 YD111111111111 已取消寄件",
    "订单 6948111 运单 YD222222222222 待揽收 取消寄件",
  ]);
  assert.equal(activeRows.length, 1);
  assert.match(activeRows[0]!, /YD222222222222/);

  // cancelOnlinePostPickup post-state guard: NEVER report cancelled while loading skeleton is visible!
  const duringSkeleton = evaluateCancelPickupAfterState({
    afterRowText: "",
    pageCancelledText: false,
    isLoading: true,
    hasExplicitEmptyState: false,
    renderedRowCount: 0,
  });
  assert.equal(duringSkeleton.outcome, "cancel_failed");

  const blankUnsettled = evaluateCancelPickupAfterState({
    afterRowText: "",
    pageCancelledText: false,
    isLoading: false,
    hasExplicitEmptyState: false,
    renderedRowCount: 0,
  });
  assert.equal(blankUnsettled.outcome, "cancel_failed");

  const settledEmpty = evaluateCancelPickupAfterState({
    afterRowText: "",
    pageCancelledText: false,
    isLoading: false,
    hasExplicitEmptyState: true,
    renderedRowCount: 0,
  });
  assert.equal(settledEmpty.outcome, "cancelled");

  const explicitStatus = evaluateCancelPickupAfterState({
    afterRowText: "订单 6948111 已取消",
    pageCancelledText: false,
    isLoading: false,
    hasExplicitEmptyState: false,
    renderedRowCount: 1,
  });
  assert.equal(explicitStatus.outcome, "cancelled");
});

// ============================================================================
// S-12: DoudianOpenApiDriver err_no check, allowAutoIncrease===false cap, full pagination,
//       classified aftersales & highRiskMakingRefunds + auto-cancel & L2-L4 self-check enabled under OpenAPI
// ============================================================================
test("S-12: OpenAPI driver checks err_no, honors allowAutoIncrease===false, paginates & classifies aftersales, and keeps browser auto-cancel & self-check", async () => {
  // 1) HTTP OpenAPI transport throws on err_no !== 0
  const httpTransport = createHttpDoudianOpenApiTransport(
    { appKey: "k", appSecret: "s", accessToken: "t" },
    (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ err_no: 40002, message: "access_token expired" }),
    })) as unknown as typeof fetch,
  );
  await assert.rejects(() => httpTransport.call("order.searchList", {}), /err_no=40002/);

  // 2) syncProductSafeStocks with allowAutoIncrease === false reads shelf stock first and NEVER raises above shelf stock
  const syncedBatches: Array<Record<string, unknown>> = [];
  const openApi = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    cloud: {
      async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
        if (action === "admin.lookupOrderFulfillmentCard") {
          return { found: true, externalOrderId: String(payload.externalOrderId), isMakingOrPast: payload.externalOrderId === "69485550001" } as unknown as T;
        }
        if (action === "admin.commitDouyinCsv") {
          return { createdPackages: 2, mergedOrders: 0, cancelledPreMake: 0 } as unknown as T;
        }
        return {} as T;
      },
    },
    transport: {
      async call<T = Record<string, unknown>>(method: string, params: Record<string, unknown>): Promise<T> {
        if (method === "sku.list") {
          return { sku_list: [{ out_sku_id: params.out_sku_id, stock_num: params.out_sku_id === "TZ-SASA-01" ? 5 : 15 }] } as unknown as T;
        }
        if (method === "sku.syncStockBatch") {
          syncedBatches.push(params);
          return {} as unknown as T;
        }
        if (method === "order.searchList") {
          const pg = Number(params.page ?? 0);
          return (pg === 0
            ? { total: 2, shop_order_list: [{ order_id: "69485550001", sku_code: "TZ-SASA-01", qty: 1, pay_amount: 5800 }] }
            : { total: 2, shop_order_list: [{ order_id: "69485550002", sku_code: "TZ-SASA-01", qty: 1, pay_amount: 5800 }] }) as unknown as T;
        }
        if (method === "afterSale.List") {
          const pg = Number(params.page ?? 0);
          return (pg === 0
            ? { total: 2, items: [{ order_info: { shop_order_id: "69485550001" }, after_sale_info: { after_sale_status_desc: "退款中" } }] }
            : { total: 2, items: [{ order_info: { shop_order_id: "69485550002" }, after_sale_info: { after_sale_status_desc: "买家已撤销" } }] }) as unknown as T;
        }
        return {} as T;
      },
    },
  });

  const stockRes = await openApi.syncProductSafeStocks([
    { skuCode: "TZ-SASA-01", productId: "p1", targetStock: 12, allowAutoIncrease: false }, // shelf=5 < 12 -> MUST skip!
    { skuCode: "TZ-PAPA-01", productId: "p2", targetStock: 8, allowAutoIncrease: false },  // shelf=15 > 8 -> MUST cap down to 8!
  ]);
  assert.equal(stockRes.updated, 1);
  assert.equal(stockRes.skippedAligned, 1);
  assert.deepEqual(syncedBatches, [{ product_id: "p2", out_sku_id: "TZ-PAPA-01", stock_num: 8 }]);

  // 3) pullOrdersAndAftersales paginates all pages, filters closed aftersales, and populates highRiskMakingRefunds
  const pullRes = await openApi.pullOrdersAndAftersales();
  assert.equal(pullRes.ordersCount, 2, "must paginate page 0 + page 1");
  assert.equal(pullRes.aftersalesCount, 1, "closed aftersale must NOT be treated as confirmed refund");
  assert.equal(pullRes.skippedClosedAftersales, 1);
  assert.deepEqual(pullRes.highRiskMakingRefunds, ["69485550001"]);

  // 4) Even when channelDriver === "doudian_openapi", autopilotEngine keeps auto-cancel pickup & L2-L4 self-checks enabled when egoDriver handles dispatch
  let cancelCalled = 0;
  let browserAddressProbeCalled = 0;
  const wsOpen = createWorkstationServer({
    statePath: null,
    queuePath: null,
    initialConfig: { channelDriver: "doudian_openapi", cloudAdminToken: "tok_open" },
    openApiConfig: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    cloudClient: {
      async invoke<T = unknown>(action: string): Promise<T> {
        if (action === "admin.getSettingsSnapshot") return { doudian: { driver: "doudian_openapi" } } as unknown as T;
        if (action === "admin.listDoudianDispatchQueue") return { groups: [] } as unknown as T;
        if (action === "admin.overview") {
          return {
            aftersaleCases: [{ packageId: "pkg_c1", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["69485550099"], trackingNo: "YD999" }],
          } as unknown as T;
        }
        return {} as T;
      },
    },
    transport: makeBaseTransport({
      async capturePassiveJson({ pageUrl }) {
        if (pageUrl.includes("address-list")) {
          browserAddressProbeCalled++;
          return {
            pageUrl,
            finalUrl: pageUrl,
            authRedirected: false,
            captchaDetected: false,
            responses: [{ url: "/shopuser/tshopuser/getAfterSaleList", status: 200, body: { data: { normal_address_count: 5, list: [] } } }],
          };
        }
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { data: { items: [] } } }],
        };
      },
      async cancelOnlinePostPickup() {
        cancelCalled++;
        return { outcome: "cancelled", detail: "已自动取消" };
      },
    }),
  });
  try {
    const sc = await wsOpen.engine.runSelfCheck({ mode: "light", force: true });
    assert.equal(browserAddressProbeCalled, 1, "L2-L3 browser probe must remain enabled under doudian_openapi dispatch fallback");
    assert.equal(sc.items.find((i) => i.id === "doudian_session")?.status, "pass");

    // Inject mock pull so cruise runs auto-cancel loop under doudian_openapi
    wsOpen.adapter.pullOrdersAndAftersales = async () => ({
      driver: "doudian_openapi",
      ordersCount: 0,
      aftersalesCount: 0,
      skippedClosedAftersales: 0,
      highRiskMakingRefunds: [],
    });
    await wsOpen.engine.runOrdersAndStockCruise({ pullOnly: true });
    assert.equal(cancelCalled, 1, "auto-cancel of cancel_pickup_pending must remain enabled under doudian_openapi");
  } finally {
    wsOpen.closeTransport();
    wsOpen.wsHub.closeAll();
  }
});

// ============================================================================
// A-01: Strict Origin allowlist + X-Workstation-Token (HTTP & WS) + cloudEndpointUrl allowlist
// ============================================================================
test("A-01: Strict origin allowlist, X-Workstation-Token on HTTP & WS, minimal /health, and cloudEndpointUrl allowlist", async () => {
  // Wildcard CloudBase & arbitrary chrome-extension rejected
  assert.equal(isAllowedWorkstationOrigin("https://attacker.tcloudbaseapp.com"), false);
  assert.equal(isAllowedWorkstationOrigin("https://attacker.service.tcloudbase.com"), false);
  assert.equal(isAllowedWorkstationOrigin("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), false);
  assert.equal(isAllowedWorkstationOrigin("https://gengduomi-d2gx44r3jda1fb1c4.tcloudbaseapp.com"), true);

  assert.equal(isAllowedCloudEndpointUrl("http://127.0.0.1:3880/wxtz-api"), true);
  assert.equal(isAllowedCloudEndpointUrl("https://gengduomi-d2gx44r3jda1fb1c4.service.tcloudbase.com/wxtz-api"), true);
  assert.equal(isAllowedCloudEndpointUrl("https://evil.attacker.com/exfil"), false);

  const ws = createWorkstationServer({ statePath: null, queuePath: null });
  assert.ok(ws.workstationToken.length >= 32);
  await new Promise<void>((resolve) => ws.server.listen(0, "127.0.0.1", resolve));
  const port = (ws.server.address() as net.AddressInfo).port;
  try {
    // 1) /health returns minimal non-sensitive payload without token
    const h = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(h.status, 200);
    const hJson = (await h.json()) as Record<string, unknown>;
    assert.deepEqual(hJson, { ok: true, status: "ok", authRequired: true });
    assert.equal(h.headers.get("access-control-allow-headers")?.includes("X-Workstation-Token"), true);

    // 2) Missing or wrong X-Workstation-Token -> 401 on /api/workstation/*
    const noTok = await fetch(`http://127.0.0.1:${port}/api/workstation/status`);
    assert.equal(noTok.status, 401);
    const badTok = await fetch(`http://127.0.0.1:${port}/api/workstation/status`, {
      headers: { "X-Workstation-Token": "wrong-token" },
    });
    assert.equal(badTok.status, 401);

    // 3) Valid token -> 200
    const okTok = await fetch(`http://127.0.0.1:${port}/api/workstation/status`, {
      headers: { "X-Workstation-Token": ws.workstationToken },
    });
    assert.equal(okTok.status, 200);

    // 4) Untrusted cloudEndpointUrl rejected with 400 (cannot redirect tokens to attacker!)
    const badCfg = await fetch(`http://127.0.0.1:${port}/api/workstation/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workstation-Token": ws.workstationToken },
      body: JSON.stringify({ cloudEndpointUrl: "https://evil.attacker.com/steal" }),
    });
    assert.equal(badCfg.status, 400);

    // 5) WebSocket upgrade enforces token (?token= or X-Workstation-Token)
    const wsUpgradeStatus = (reqPath: string) =>
      new Promise<number>((resolve, reject) => {
        const sock = net.createConnection(port, "127.0.0.1", () => {
          sock.write(
            `GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        sock.once("data", (buf) => {
          const line = buf.toString("utf8").split("\r\n")[0] ?? "";
          const m = /HTTP\/1\.1\s+(\d+)/.exec(line);
          sock.destroy();
          resolve(m ? Number(m[1]) : 0);
        });
        sock.on("error", reject);
      });

    assert.equal(await wsUpgradeStatus("/"), 401, "WS upgrade without token must return 401");
    assert.equal(await wsUpgradeStatus("/?token=wrong"), 401, "WS upgrade with wrong token must return 401");
    assert.equal(await wsUpgradeStatus(`/?token=${ws.workstationToken}`), 101, "WS upgrade with valid ?token= must return 101");
  } finally {
    ws.closeTransport();
    ws.wsHub.closeAll();
    await new Promise<void>((resolve) => ws.server.close(() => resolve()));
  }
});

// ============================================================================
// F-01: Multi-SKU clone readback verification + exact SKU token boundary match
// ============================================================================
test("F-01: Multi-SKU clone listing rejects missing -CUST SKU in readback and stock drawer exact SKU matcher rejects prefix collisions", async () => {
  assert.equal(matchesExactSkuToken("常规款 TZ-MOMO-01 库存 10", "TZ-MOMO-01"), true);
  assert.equal(matchesExactSkuToken("定制款 TZ-MOMO-01-CUST 库存 10", "TZ-MOMO-01"), false);
  assert.equal(matchesExactSkuToken("定制款 TZ-MOMO-01-CUST 库存 10", "TZ-MOMO-01-CUST"), true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-f01-"));
  try {
    const multiSkuSpec: DoudianListingDraftSpec = {
      skuCode: "TZ-MOMO-01",
      templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
      leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
      title: "原创手工钩织毛线momo小花挂件包包挂饰",
      mainImagePaths: [],
      detailImagePaths: [],
      shipMode: { kind: "presale", days: 5 },
      skus: [
        { specLabel: "常规款", skuCode: "TZ-MOMO-01", priceFen: 5800, initialSafeStock: 6 },
        { specLabel: "定制款", skuCode: "TZ-MOMO-01-CUST", priceFen: 6800, initialSafeStock: 4 },
      ],
      publishAction: "save_draft",
    };

    // If transport only filled SKU 0 and missed TZ-MOMO-01-CUST, productCloneWriter MUST fail readback & emit persisted fallback .xlsx
    const failRes = await runProductCloneWriter(multiSkuSpec, {
      locators: loadEffectiveLocators(),
      fallbackOutputDir: tmpDir,
      transport: makeBaseTransport({
        async executeCloneListing({ spec }) {
          return {
            ok: true,
            mode: "SaveDraft",
            readback: {
              title: spec.title,
              skuCodes: ["TZ-MOMO-01"],
              pricesFen: [5800],
              stocks: [6],
            },
            checkPassed: true,
            checkMessages: [],
          };
        },
      }),
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.mode, "XlsxFallback");
    assert.ok(failRes.fallbackXlsxFilePath && fs.existsSync(failRes.fallbackXlsxFilePath));

    // When ALL SKUs match in readback, it succeeds
    const okRes = await runProductCloneWriter(multiSkuSpec, {
      locators: loadEffectiveLocators(),
      fallbackOutputDir: tmpDir,
      transport: makeBaseTransport({
        async executeCloneListing({ spec }) {
          return {
            ok: true,
            mode: "SaveDraft",
            readback: {
              title: spec.title,
              skuCodes: ["TZ-MOMO-01", "TZ-MOMO-01-CUST"],
              pricesFen: [5800, 6800],
              stocks: [6, 4],
            },
            checkPassed: true,
            checkMessages: [],
          };
        },
      }),
    });
    assert.equal(okRes.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// F-04: Per-line un-aggregated shipping bills prevent Day 1 + Day 2 double-counting
// ============================================================================
test("F-04: Day 1 + Day 2 shipping bill reconciliation against cloud produces exact 380 fen (never 680 double-count)", async () => {
  const db = new InMemoryDb();
  const now = 1_764_200_000_000;
  await seedDevBaseline(db, { nowUtcMs: now, bankCryptoSecret: BANK_KEY });
  const cloud = makeCloudClient(db, now);

  await db.put(COLLECTIONS.SHIPMENTS, {
    _id: "ship_f04_1",
    packageId: "pkg_f04_1",
    fulfillMode: "douyin_online",
    trackingNo: "ZT758000999",
    pickupRetryCount: 0,
    status: "in_transit",
    version: 1,
    updatedAt: now,
  } satisfies ShipmentDoc);

  // Day 1: only pre-deduction b1 (300 fen)
  const day1 = parseDoudianShippingBillJson({
    data: { list: [{ id: "B1", logisticsNo: "ZT758000999", feeCategoryId: 601, settlementAmount: 300, settlementAmountYuan: "3" }] },
  });
  assert.equal(day1.bills.length, 1);
  await cloud.invoke("admin.reconcileDouyinShippingBills", { bills: day1.bills });
  const afterDay1 = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, "ship_f04_1");
  assert.equal(afterDay1?.shippingCostFen, 300);

  // Day 2: Doudian returns BOTH B1 (300 fen) AND weight-diff B2 (80 fen)
  const day2 = parseDoudianShippingBillJson({
    data: {
      list: [
        { id: "B1", logisticsNo: "ZT758000999", feeCategoryId: 601, settlementAmount: 300, settlementAmountYuan: "3" },
        { id: "B2", logisticsNo: "ZT758000999", feeCategoryId: 602, settlementAmount: 80, settlementAmountYuan: "0.8" },
      ],
    },
  });
  assert.equal(day2.bills.length, 2);
  await cloud.invoke("admin.reconcileDouyinShippingBills", { bills: day2.bills });
  const afterDay2 = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, "ship_f04_1");
  assert.equal(afterDay2?.shippingCostFen, 380, "Day 2 must add only B2 (+80), NEVER double-count B1 to 680");
});

// ============================================================================
// C-06: TaskQueue error classification (no order ID `401` false positive, no generic FORBIDDEN auth trip)
// ============================================================================
test("C-06: Order IDs containing 401 and generic business FORBIDDEN do NOT trip paused_auth; explicit auth errors do", () => {
  assert.equal(classifyTaskError(new Error("订单 6948123401567890123 同步失败")), "transient");
  assert.equal(classifyTaskError(new Error("[FORBIDDEN] 该 SKU 无权修改")), "transient");
  assert.equal(classifyTaskError(new Error("HTTP_401 Unauthorized")), "auth");
  assert.equal(classifyTaskError(new Error("HTTP 401 login required")), "auth");
  assert.equal(classifyTaskError(new Error("AUTH_EXPIRED: 登录已过期")), "auth");
  assert.equal(classifyTaskError(new Error("TOKEN_EXPIRED")), "auth");
  assert.equal(classifyTaskError(new Error("未登录")), "auth");
  assert.equal(classifyTaskError(new Error("令牌已过期")), "auth");
  assert.equal(classifyTaskError(new Error("工作站正忙（当前阶段：发件中）")), "busy");
});

// ============================================================================
// Q-01: Busy-lock deferral does NOT burn attempts -> dead_letter + CST 09:30/15:30 daily scheduler
// ============================================================================
test("Q-01: Busy engine defers queued tasks without burning attempts and CST daily scheduler fires 09:30 reconcile & 15:30 dispatch once after success", async () => {
  let busy = true;
  let execCalls = 0;
  let clock = 1_764_300_000_000;
  const q = new WorkstationTaskQueue({
    queuePath: null,
    maxAttempts: 2,
    busyRetryDelayMs: 50,
    nowFn: () => clock,
    isBusy: () => busy,
    executor: async () => {
      execCalls++;
      if (execCalls === 1) throw new Error("工作站正忙（当前阶段：同步中），请稍后再试");
      return { ok: true };
    },
  });
  try {
    q.enqueue({ kind: "reconcile", idempotencyKey: "q01_busy_test" });
    await q.drain();
    assert.equal(q.getSnapshot().tasks[0]!.attempts, 0, "busy pre-check must not burn attempts");
    assert.equal(q.getSnapshot().counts.dead_letter, 0);

    busy = false;
    await q.drain(); // first call throws busy error -> rolls back attempt to 0, retrying
    assert.equal(q.getSnapshot().tasks[0]!.attempts, 0, "busy lock error must not burn attempt");
    assert.equal(q.getSnapshot().counts.dead_letter, 0);

    clock += 100;
    await q.drain(); // second call succeeds
    assert.equal(q.getSnapshot().counts.succeeded, 1);
  } finally {
    q.dispose();
  }

  // CST daily scheduler: 09:30 reconcile & 15:30 dispatch (records completion key ONLY after success)
  let reconcileCount = 0;
  let dispatchCount = 0;
  let failReconcileOnce = true;

  const egoDriver = new DoudianEgoCdpDriver({ transport: makeBaseTransport() });
  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver });
  adapter.reconcileParcelsAndBills = async () => {
    reconcileCount++;
    if (failReconcileOnce) {
      failReconcileOnce = false;
      throw new Error("temporary reconcile glitch");
    }
    return { driver: "ego_cdp", newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 };
  };
  adapter.executeDispatchWave = async () => {
    dispatchCount++;
    return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0 };
  };

  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver,
    initialConfig: { autopilotEnabled: true, reconcileTimeCst: "09:30", dispatchTimeCst: "15:30" },
  });
  try {
    // 09:15 CST -> neither triggers
    const t0915 = Date.parse("2026-12-09T09:15:00+08:00");
    assert.equal((await engine.tickDailySchedule(t0915)).triggered, "none");

    // 09:35 CST -> reconcile triggers and fails -> must NOT mark dateKey completed!
    const t0935 = Date.parse("2026-12-09T09:35:00+08:00");
    await assert.rejects(() => engine.tickDailySchedule(t0935), /temporary reconcile glitch/);
    assert.equal(reconcileCount, 1);

    // 09:36 CST (1m later) -> 5m backoff blocks 60s retry storm
    assert.equal((await engine.tickDailySchedule(t0935 + 60_000)).triggered, "none");
    assert.equal(reconcileCount, 1);

    // 09:40 CST (5m later) -> retries reconcile and succeeds -> now marks dateKey completed
    assert.equal((await engine.tickDailySchedule(t0935 + 5 * 60_000)).triggered, "reconcile");
    assert.equal(reconcileCount, 2);
    // Repeat at 10:00 CST -> does NOT re-fire reconcile
    assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-09T10:00:00+08:00"))).triggered, "none");
    assert.equal(reconcileCount, 2);

    // 15:35 CST -> dispatch triggers once and marks completed
    const t1535 = Date.parse("2026-12-09T15:35:00+08:00");
    assert.equal((await engine.tickDailySchedule(t1535)).triggered, "dispatch");
    assert.equal(dispatchCount, 1);
    assert.equal((await engine.tickDailySchedule(t1535 + 60_000)).triggered, "none");
    assert.equal(dispatchCount, 1);
  } finally {
    engine.dispose();
  }
});

// ============================================================================
// Q-02: SalesChannelAdapter rethrows auth/captcha/compliance errors, writes .xlsx fallback to disk,
//       and generateStockUpdateXlsx respects allowAutoIncrease === false
// ============================================================================
test("Q-02: SalesChannelAdapter rethrows AUTH/CAPTCHA/compliance errors, persists fallback .xlsx on disk, and honors allowAutoIncrease===false", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-q02-"));
  try {
    const validSpec: DoudianListingDraftSpec = {
      skuCode: "TZ-MOMO-01",
      templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
      leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
      title: "原创手工钩织毛线momo小花挂件包包挂饰",
      mainImagePaths: [],
      detailImagePaths: [],
      shipMode: { kind: "presale", days: 5 },
      skus: [{ skuCode: "TZ-MOMO-01", priceFen: 5800, initialSafeStock: 6 }],
      publishAction: "save_draft",
    };

    const forbiddenSpec: DoudianListingDraftSpec = {
      ...validSpec,
      title: "全网最低公益手工钩织毛线momo小花挂件",
    };

    let mode: "auth" | "captcha" | "dom_fail" = "auth";
    const mockDriver = {
      driverKind: "ego_cdp" as const,
      async createProductFromTemplate() {
        if (mode === "auth") throw new Error("AUTH_EXPIRED: 登录已失效");
        if (mode === "captcha") throw new Error("CAPTCHA_REQUIRED: 弹出滑块");
        throw new Error("DOM selector timeout");
      },
      async syncProductSafeStocks() {
        if (mode === "auth") throw new Error("AUTH_EXPIRED: 登录已失效");
        if (mode === "captcha") throw new Error("CAPTCHA_REQUIRED: 弹出滑块");
        throw new Error("stock drawer DOM changed");
      },
      async pullOrdersAndAftersales() { throw new Error("unused"); },
      async executeDispatchWave() { throw new Error("unused"); },
      async reconcileParcelsAndBills() { throw new Error("unused"); },
      async prepareWeaverAddressSync() { throw new Error("unused"); },
    };

    const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: mockDriver, fallbackOutputDir: tmpDir });

    // 1) Compliance / forbidden words MUST throw (never export illegal listing to .xlsx)
    await assert.rejects(() => adapter.createProductFromTemplate(forbiddenSpec), /违规|禁用词|建品前置校验拦截/);

    // 2) AUTH_EXPIRED & CAPTCHA_REQUIRED MUST rethrow in both createProductFromTemplate & syncProductSafeStocks
    mode = "auth";
    await assert.rejects(() => adapter.createProductFromTemplate(validSpec), /AUTH_EXPIRED/);
    await assert.rejects(() => adapter.syncProductSafeStocks([{ skuCode: "TZ-MOMO-01", targetStock: 5 }]), /AUTH_EXPIRED/);
    mode = "captcha";
    await assert.rejects(() => adapter.createProductFromTemplate(validSpec), /CAPTCHA_REQUIRED/);
    await assert.rejects(() => adapter.syncProductSafeStocks([{ skuCode: "TZ-MOMO-01", targetStock: 5 }]), /CAPTCHA_REQUIRED/);

    // 3) Legitimate DOM fallback writes real .xlsx files to disk
    mode = "dom_fail";
    const prodFb = await adapter.createProductFromTemplate(validSpec);
    assert.equal(prodFb.mode, "XlsxFallback");
    assert.ok(prodFb.fallbackXlsxFilePath && fs.existsSync(prodFb.fallbackXlsxFilePath));
    assert.ok(fs.statSync(prodFb.fallbackXlsxFilePath!).size > 100);

    const stockFb = await adapter.syncProductSafeStocks([
      { skuCode: "TZ-MOMO-01", currentShelfStock: 10, targetStock: 5, allowAutoIncrease: false },
    ]);
    assert.ok(stockFb.fallbackXlsxFilePath && fs.existsSync(stockFb.fallbackXlsxFilePath));

    // 4) generateStockUpdateXlsx respects allowAutoIncrease === false (never raises above currentShelfStock)
    const xlsx = generateStockUpdateXlsx([
      { skuCode: "TZ-SKIP-UP", currentShelfStock: 3, targetStock: 10, allowAutoIncrease: false },
      { skuCode: "TZ-SKIP-UNKNOWN", targetStock: 10, allowAutoIncrease: false },
      { skuCode: "TZ-CAP-DOWN", currentShelfStock: 10, targetStock: 4, allowAutoIncrease: false },
    ]);
    assert.equal(xlsx.rowCount, 1);
    const parsedRows = await parseSpreadsheetBytes(xlsx.buffer);
    assert.equal(parsedRows.length, 2);
    assert.equal(parsedRows[1]![1], "TZ-CAP-DOWN");
    assert.equal(parsedRows[1]![3], "4");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Q-05: Live doudianShopId + chunking <=500 closedRefundExternalIds & <=200 anomalyItems
// ============================================================================
test("Q-05: egoCdpDriver reads live doudianShopId dynamically and chunks closedRefundExternalIds (<=500) & anomalyItems (<=200)", async () => {
  let liveShop = "D1";
  const commitCalls: Array<{ shopId?: string; closedLen: number }> = [];
  const anomalyBatchSizes: number[] = [];

  const closedItems = Array.from({ length: 520 }, (_, i) => ({
    after_sale_info: { after_sale_status: 28 },
    order_info: { shop_order_id: `694870000000000${String(i).padStart(4, "0")}` },
  }));
  const anomalyParcels = Array.from({ length: 245 }, (_, i) => ({
    trackNo: `ZT758000${String(i).padStart(5, "0")}`,
    express: "zhongtong",
    collectTime: 1764210000,
    exceptionList: [{ exceptionName: "滞留", statusDesc: "待处理" }],
    orderList: [`694880000000000${String(i).padStart(4, "0")}`],
  }));

  const driver = new DoudianEgoCdpDriver({
    doudianShopId: "D1",
    getLiveConfig: () => ({ doudianShopId: liveShop }),
    cloud: {
      async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
        if (action === "admin.commitDouyinCsv") {
          commitCalls.push({
            shopId: typeof payload.doudianShopId === "string" ? payload.doudianShopId : undefined,
            closedLen: Array.isArray(payload.closedRefundExternalIds) ? payload.closedRefundExternalIds.length : 0,
          });
          return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 } as unknown as T;
        }
        if (action === "admin.reportDoudianAnomalies") {
          const items = Array.isArray(payload.items) ? payload.items : [];
          anomalyBatchSizes.push(items.length);
          return { ticketsCreated: items.length } as unknown as T;
        }
        return {} as T;
      },
    },
    transport: makeBaseTransport({
      async capturePassiveJson({ pageUrl }) {
        if (pageUrl.includes("order/list")) {
          return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [{ url: "/api/order/searchlist", status: 200, body: { data: [] } }] };
        }
        if (pageUrl.includes("aftersale")) {
          return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [{ url: "/after_sale/pc/list", status: 200, body: { data: { items: closedItems, total: closedItems.length } } }] };
        }
        if (pageUrl.includes("parcelCenter")) {
          return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [{ url: "/shopuser/power/getPackageList", status: 200, body: { data: { list: anomalyParcels } } }] };
        }
        return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
      },
    }),
  });

  // Switch shop dynamically AFTER construction -> must use D2, NOT stale D1!
  liveShop = "D2";
  await driver.pullOrdersAndAftersales();
  assert.deepEqual(commitCalls, [
    { shopId: "D2", closedLen: 500 },
    { shopId: "D2", closedLen: 20 },
  ]);

  const rec = await driver.reconcileParcelsAndBills();
  assert.deepEqual(anomalyBatchSizes, [200, 45]);
  assert.equal(rec.anomaliesReported, 245);
});

// ============================================================================
// Q-08: Self-check green-only cache + bypass on heal/config change + live driver post-L1 + shop-scoped dispatch queue
// ============================================================================
test("Q-08: Self-check never caches red reports, bypasses cache on heal, reads driver after L1 sync, and scopes L3/L4 queue by doudianShopId", async () => {
  const queueQueryShops: Array<string | undefined> = [];
  let simAuthExpired = true;

  const ws = createWorkstationServer({
    statePath: null,
    queuePath: null,
    initialConfig: { doudianShopId: "D2", cloudAdminToken: "" },
    openApiConfig: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D2" },
    cloudClient: {
      async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
        if (action === "admin.getSettingsSnapshot") {
          return { doudian: { driver: "doudian_openapi" } } as unknown as T;
        }
        if (action === "admin.systemHealthCheck") {
          return { healthy: true, status: "green" } as unknown as T;
        }
        if (action === "admin.listDoudianDispatchQueue") {
          queueQueryShops.push(typeof payload.doudianShopId === "string" ? payload.doudianShopId : undefined);
          return { groups: [] } as unknown as T;
        }
        return {} as T;
      },
    },
    transport: makeBaseTransport({
      async capturePassiveJson({ pageUrl }) {
        if (pageUrl.includes("address-list")) {
          if (simAuthExpired) {
            return { pageUrl, finalUrl: "https://fxg.jinritemai.com/login", authRedirected: true, captchaDetected: false, responses: [] };
          }
          return {
            pageUrl,
            finalUrl: pageUrl,
            authRedirected: false,
            captchaDetected: false,
            responses: [{ url: "/shopuser/tshopuser/getAfterSaleList", status: 200, body: { data: { normal_address_count: 3, list: [] } } }],
          };
        }
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "/after_sale/pc/list", status: 200, body: { data: { items: [] } } }],
        };
      },
    }),
  });
  try {
    // 1) First light check fails (missing token -> red)
    const r1 = await ws.engine.runSelfCheck({ mode: "light", force: false });
    assert.equal(r1.status, "red");

    // 2) Repeat light check after token heal WITHOUT force MUST NOT return stale cached red report
    ws.engine.updateConfig({ cloudAdminToken: "tok_healed" });
    const r2 = await ws.engine.runSelfCheck({ mode: "light", force: false });
    assert.equal(r2.fromCache, false, "must NOT serve stale red cache after token heal");
    assert.equal(r2.status, "red", "second check fails L2 authRedirected");

    // 3) Third light check WITHOUT force and WITHOUT config change STILL bypasses cache because r2 was red!
    simAuthExpired = false;
    const r3 = await ws.engine.runSelfCheck({ mode: "light", force: false });
    assert.equal(r3.fromCache, false, "red report must NEVER be cached");
    assert.equal(r3.status, "green");
    assert.equal(ws.engine.getSnapshot().config.channelDriver, "doudian_openapi");
    assert.match(r3.items.find((i) => i.id === "cloud_auth_and_config")?.summary ?? "", /doudian_openapi/);
    assert.ok(queueQueryShops.includes("D2"), "L3/L4 must query admin.listDoudianDispatchQueue scoped to doudianShopId=D2");

    // 4) Green report IS cached for repeat light check, EXCEPT when healedNotes is non-empty!
    const r4 = await ws.engine.runSelfCheck({ mode: "light", force: false });
    assert.equal(r4.fromCache, true);
    const r5 = await ws.engine.runSelfCheck({ mode: "light", force: false, healedNotes: ["已刷新凭证"] });
    assert.equal(r5.fromCache, false, "non-empty healedNotes must bypass green cache");
  } finally {
    ws.closeTransport();
    ws.wsHub.closeAll();
  }
});

test("Wave1 P0-3/P0-5/P1-2: regional CloudBase URL allowlist, multi-order WAL pending_waybill_upload + Fail-Closed crash recovery, and single tax brake", async () => {
  // P0-3: regional CloudBase gateway URL must be allowed
  assert.equal(
    isAllowedCloudEndpointUrl("https://gengduomi-d2gx44r3jda1fb1c4-1440904924.ap-shanghai.app.tcloudbase.com/wxtz-api"),
    true,
  );

  // P0-5: multi-order batch without immediate tracking stays pending_waybill_upload and crash recovery Fail-Closed preserves WAL on empty parcelCenter
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-wal-w1-"));
  const walPath = path.join(tmpDir, "wal.json");
  const db = new InMemoryDb();
  const now = Date.UTC(2026, 10, 24, 2, 0, 0);
  await seedDevBaseline(db, { nowUtcMs: now, bankCryptoSecret: BANK_KEY });

  let parcelRespCount = 0;
  const fakeTransport: EgoBrowserTransport = makeBaseTransport({
    async capturePassiveJson({ pageUrl }) {
      if (pageUrl.includes("aftersale")) {
        return {
          pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false,
          responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { total: 0, list: [] } } }],
        };
      }
      if (pageUrl.includes("parcel") && parcelRespCount++ === 0) {
        return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
      }
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
    },
    async executeOnlinePostGroup({ input }) {
      const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递");
      return {
        ok: true,
        submitted: true,
        capturedTrackingNos: [],
        firstSnapshot: snap,
        secondSnapshot: snap,
      };
    },
  });
  const cloud = makeCloudClient(db, now);
  const driver = new DoudianEgoCdpDriver({
    transport: fakeTransport,
    cloud,
    dispatchCheckpointPath: walPath,
    waybillRetryDelaysMs: [0],
    getLiveConfig: () => ({ doudianShopId: "D1", primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", maxFreightFen: 600 }),
  });

  // Seed a synced D1 weaver and 2 ready_to_ship packages in distinct cities so it runs full_auto multi-order batch without immediate tracking
  const w0Id = "usr_w_wal_w1";
  await db.put(COLLECTIONS.USERS, {
    _id: w0Id, roles: ["weaver"], funnelStage: "approved", pool: "live", region: "jzh",
    weaverNo: "ZJ26888", name: "林测试", phone: "13800008888", acceptingOrders: true,
    doudianShopId: "D1", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-ZJ26888-林测试",
    creditScore: 100, consecutiveTimeouts: 0, speedFactor: 1, capacityMinPerDay: 240,
    createdAt: now, updatedAt: now,
  });
  await db.put(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_wal_m1", channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship",
    assignedWeaverId: w0Id, orderIds: ["ord_wal_m1"], externalOrderIds: ["DY_WAL_M1"], totalMin: 60, attemptCount: 1,
    buyerProvince: "浙江省", buyerCity: "杭州市",
    itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "sasa", qty: 1, standardMin: 60, yarnBomSnapshot: [], materialCostFen: 300, craftFeeFen: 2800, yarnPoolAccrualFen: 400, weaverShipShareFen: 300, saleType: "made_to_order" }],
    reviewMode: "skip", createdAt: now, updatedAt: now, version: 1,
  });
  await db.put(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_wal_m2", channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship",
    assignedWeaverId: w0Id, orderIds: ["ord_wal_m2"], externalOrderIds: ["DY_WAL_M2"], totalMin: 60, attemptCount: 1,
    buyerProvince: "江苏省", buyerCity: "苏州市",
    itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "sasa", qty: 1, standardMin: 60, yarnBomSnapshot: [], materialCostFen: 300, craftFeeFen: 2800, yarnPoolAccrualFen: 400, weaverShipShareFen: 300, saleType: "made_to_order" }],
    reviewMode: "skip", createdAt: now, updatedAt: now, version: 1,
  });

  await driver.executeDispatchWave({ mode: "full_auto", weaverIds: [w0Id] });
  const walAfter = loadDispatchCheckpoints(walPath);
  assert.equal(walAfter[0]?.status, "pending_waybill_upload");

  // Next wave sees pending_waybill_upload, hits empty parcelCenter (parcelRespCount=0 -> responses:[]) and MUST Fail-Closed preserving WAL
  await assert.rejects(() => driver.executeDispatchWave({ mode: "full_auto", weaverIds: [w0Id] }), /Fail-Closed/);
  assert.equal(loadDispatchCheckpoints(walPath).length, 1);

  // P1-2: Real cloud admin.liveSafeStockPlan -> WorkstationAutopilotEngine.runSafeStockCruise applies tax brake ONCE (not ratio^2)
  const dbTax = new InMemoryDb();
  await seedDevBaseline(dbTax, { nowUtcMs: now, bankCryptoSecret: BANK_KEY });
  await dbTax.put(COLLECTIONS.ORDERS, {
    _id: "ord_tax_warn", buyerUserId: "usr_b_tax", channel: "mp_wechat", legalEntityId: "sole_prop",
    skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 8_750_000, status: "paid", createdAt: now, updatedAt: now, version: 1,
  });
  const taxCloud = makeCloudClient(dbTax, now);
  const directPlan = await taxCloud.invoke<Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number }>>(
    "admin.liveSafeStockPlan",
    { horizonDays: 5 },
  );
  const syncedTargets: Array<{ skuCode: string; targetStock: number }> = [];
  const egoTax = new DoudianEgoCdpDriver({ transport: makeBaseTransport(), cloud: taxCloud });
  const adapterTax = {
    driverKind: "ego_cdp" as const,
    async syncProductSafeStocks(targets: ReadonlyArray<{ skuCode: string; targetStock: number }>) {
      for (const t of targets) syncedTargets.push({ skuCode: t.skuCode, targetStock: t.targetStock });
      return {
        driver: "ego_cdp" as const,
        updated: targets.length,
        skippedAligned: 0,
        readbackMismatches: [],
        details: targets.map((t) => ({ skuCode: t.skuCode, targetStock: t.targetStock, action: "updated" as const })),
      };
    },
  } as unknown as SalesChannelAdapter;
  const engineTax = new WorkstationAutopilotEngine({
    adapter: adapterTax,
    egoDriver: egoTax,
    cloud: taxCloud,
    initialConfig: { doudianShopId: "D1" },
  });
  await engineTax.runSafeStockCruise();
  assert.ok(syncedTargets.length > 0);
  for (const t of syncedTargets) {
    assert.equal(t.targetStock, directPlan[t.skuCode]?.totalSafeQty, `Workstation must not double-brake ${t.skuCode}`);
  }
  engineTax.dispose();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Wave 3 (P1-20..P1-24): Workstation queue idempotency/retry reconcile, clone tuple alignment, fail-closed probes, OpenAPI canonical signing, and bill reversals", async () => {
  // P1-20: Succeeded task deduplicates on same idempotencyKey; dispatch transient retry marks requiresReconcileBeforeRetry
  let clock = 1_700_000_000_000;
  let dispatchAttempts = 0;
  let reconciledBeforeRetry = false;
  const q = new WorkstationTaskQueue({
    queuePath: null,
    retryBackoffMs: [100],
    maxAttempts: 3,
    nowFn: () => clock,
    reconcileBeforeDispatch: async () => {
      reconciledBeforeRetry = true;
    },
    executor: async (task) => {
      if (task.kind === "sync_orders") return { ok: true };
      dispatchAttempts++;
      if (dispatchAttempts === 1) throw new Error("transient network reset");
      return { ok: true };
    },
  });
  const s1 = q.enqueue({ kind: "sync_orders", idempotencyKey: "k_once" });
  await q.drain();
  assert.equal(q.getSnapshot().counts.succeeded, 1);
  const s2 = q.enqueue({ kind: "sync_orders", idempotencyKey: "k_once" });
  assert.equal(s2.deduplicated, true, "succeeded task must keep deduplicating same idempotencyKey");
  assert.equal(s2.task.id, s1.task.id);

  q.enqueue({ kind: "dispatch", idempotencyKey: "k_disp_1" });
  await q.drain();
  const retryingTask = q.getSnapshot().tasks.find((t) => t.idempotencyKey === "k_disp_1");
  assert.equal(retryingTask?.status, "retrying");
  assert.equal(retryingTask?.requiresReconcileBeforeRetry, true, "dispatch retry must force parcelCenter reconcile before re-shipping");
  clock += 200;
  await q.drain();
  assert.equal(reconciledBeforeRetry, true);
  assert.equal(dispatchAttempts, 2);
  q.dispose();

  // P1-21: productCloneWriter enforces exact SKU length + tuple alignment and executes real verifyCandidate probe
  const locators = loadEffectiveLocators();
  let verifiedProbeCalled = false;
  const healerServer = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ selector: "#real-title" }));
  });
  await new Promise<void>((resolve) => healerServer.listen(0, "127.0.0.1", resolve));
  const healerPort = (healerServer.address() as net.AddressInfo).port;
  const cloneTransport: EgoBrowserTransport = {
    async capturePassiveJson() { throw new Error("unused"); },
    async executeCloneListing(params) {
      if (params.verifySelectorOnly) {
        verifiedProbeCalled = params.verifySelectorOnly.candidateSelector === "#real-title";
        return {
          ok: verifiedProbeCalled,
          mode: "ReadyForHumanPublish",
          readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
          checkPassed: verifiedProbeCalled,
          checkMessages: [],
        };
      }
      return {
        ok: true,
        mode: "SaveDraft",
        ariaSnapshot: "textbox 'Title'",
        readback: {
          title: params.spec.title,
          skuCodes: ["W3-SKU-01", "W3-SKU-02"],
          pricesFen: [6800, 5800],
          stocks: [6, 6],
        },
        checkPassed: true,
        checkMessages: [],
      };
    },
    async executeStockDrawerUpdate() { throw new Error("unused"); },
    async executeOnlinePostGroup() { throw new Error("unused"); },
    async executeAddressModalPrefill() { throw new Error("unused"); },
  };
  let misaligned: Awaited<ReturnType<typeof runProductCloneWriter>>;
  try {
    misaligned = await runProductCloneWriter(
      {
        skuCode: "W3-SKU-01",
        templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
        leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
        title: "手工钩织波浪花束毛线包挂件测试款",
        mainImagePaths: [],
        detailImagePaths: [],
        shipMode: { kind: "presale", days: 5 },
        skus: [
          { specLabel: "常规", skuCode: "W3-SKU-01", priceFen: 5800, initialSafeStock: 6 },
          { specLabel: "定制", skuCode: "W3-SKU-02", priceFen: 6800, initialSafeStock: 6 },
        ],
        publishAction: "save_draft",
      },
      {
        transport: cloneTransport,
        locators,
        healerUrl: `http://127.0.0.1:${healerPort}/heal`,
        fallbackOutputDir: os.tmpdir(),
      },
    );
  } finally {
    await new Promise<void>((resolve) => healerServer.close(() => resolve()));
  }
  assert.equal(misaligned.ok, false, "swapped price/SKU tuple must fail readback and emit .xlsx fallback");
  assert.equal(misaligned.mode, "XlsxFallback");
  assert.equal(verifiedProbeCalled, true, "attemptAriaSelectorHeal must invoke real verifySelectorOnly probe");
  if (misaligned.fallbackXlsxFilePath && fs.existsSync(misaligned.fallbackXlsxFilePath)) {
    fs.unlinkSync(misaligned.fallbackXlsxFilePath);
  }

  // P1-22: probeSessionAndAddressBook & probeActiveAftersalesFast Fail-Closed on empty 0-200 / truncated
  const emptyProbeTransport: EgoBrowserTransport = {
    async capturePassiveJson({ pageUrl }) {
      return {
        pageUrl,
        finalUrl: pageUrl,
        authRedirected: false,
        captchaDetected: false,
        responses: [],
      };
    },
    async executeCloneListing() { throw new Error("unused"); },
    async executeStockDrawerUpdate() { throw new Error("unused"); },
    async executeOnlinePostGroup() { throw new Error("unused"); },
    async executeAddressModalPrefill() { throw new Error("unused"); },
  };
  const emptyDriver = new DoudianEgoCdpDriver({ transport: emptyProbeTransport });
  await assert.rejects(() => emptyDriver.probeSessionAndAddressBook(), /HTTP 200/);
  await assert.rejects(() => emptyDriver.probeActiveAftersalesFast(), /未捕获到有效的售后列表/);

  // P1-23 + P1-24: OpenAPI nested canonical JSON + CST UTC+8 timestamp + exact weaverNo boundary + negative bill reversal
  const seenUrls: string[] = [];
  const seenBodies: string[] = [];
  const oaTransport = createHttpDoudianOpenApiTransport(
    { appKey: "k_test", appSecret: "sec_test", accessToken: "tok_test", baseUrl: "https://openapi.example.test" },
    (async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      seenUrls.push(u.toString());
      seenBodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ err_no: 0, data: { addresses: [{ id: "a1", user_name: "D1-ZJ26010-陈姨", is_default: 0, is_send_default: 0 }] } }), { status: 200 });
    }) as typeof fetch,
  );
  await oaTransport.call("order.searchList", { z: 1, nested: { b: 2, a: 3 }, a: 0 });
  assert.equal(seenBodies[0], '{"a":0,"nested":{"a":3,"b":2},"z":1}', "canonicalParamJson must recursively sort nested keys");
  const sentTs = new URL(seenUrls[0]!).searchParams.get("timestamp") ?? "";
  assert.match(sentTs, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  // Verify exact UTC+8 offset against UTC clock within 10s tolerance
  const parsedAsUtc = Date.parse(sentTs.replace(" ", "T") + "Z");
  const expectedCstMs = Date.now() + 8 * 3600 * 1000;
  assert.ok(Math.abs(parsedAsUtc - expectedCstMs) < 15_000, "OpenAPI timestamp must use CST UTC+8");

  const oa = new DoudianOpenApiDriver({
    config: { appKey: "k_test", appSecret: "sec_test", accessToken: "tok_test" },
    transport: oaTransport,
  });
  const addrCheck = await oa.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "ZJ2601", inFlightPackageCount: 0 });
  assert.equal(addrCheck.safeToDelete, false, "ZJ2601 must NEVER substring-match ZJ26010");

  const billParsed = parseDoudianShippingBillJson({
    data: {
      list: [
        { id: "r_cancel", chargeNo: "77001", settlementAmount: -300, settlementAmountYuan: "-3", extendMap: { charge_node: "ONLINE-DELIVER_Order_Canceled" } },
        { id: "r_adj", logisticsNo: "YT999", settlementAmountYuan: "-1.20" },
        { id: "r_bad_unit", logisticsNo: "YT999", settlementAmount: 5 },
      ],
    },
  });
  assert.equal(billParsed.cancelledRefundRowsSkipped, 1);
  assert.equal(billParsed.bills.length, 2);
  assert.equal(billParsed.bills[0]?.totalCostFen, 500, "Integer settlementAmount without unit=fen must parse as yuan -> 500 fen and sort before negative reversal on same trackingNo");
  assert.equal(billParsed.bills[1]?.totalCostFen, -120, "Non-cancel negative bill adjustment must emit signed negative Fen row after positive charge");
  const adjRow = billParsed.bills.find((b) => b.totalCostFen === -120);
  assert.ok(adjRow, "Expected -120 fen adjustment row");

  // Standalone Day-2 negative freight adjustment reconciles against ShipmentDoc.shippingCostFen and still blocks net < 0
  const billNow = 1_760_000_000_000;
  const dbBill = new InMemoryDb();
  await seedDevBaseline(dbBill, { nowUtcMs: billNow, bankCryptoSecret: BANK_KEY });
  await dbBill.insert(COLLECTIONS.SHIPMENTS, {
    _id: "ship_w3_neg_1",
    packageId: "pkg_w3_neg_1",
    fulfillMode: "douyin_online",
    trackingNo: "YT999",
    status: "in_transit",
    pickupRetryCount: 0,
    version: 1,
    updatedAt: billNow,
  } satisfies ShipmentDoc);
  const billCloud = makeCloudClient(dbBill, billNow);
  await billCloud.invoke("admin.reconcileDouyinShippingBills", {
    bills: [{ trackingNo: "YT999", totalCostFen: 500, billKey: "YT999|id:d1" }],
  });
  await billCloud.invoke("admin.reconcileDouyinShippingBills", {
    bills: [adjRow!],
  });
  const shipAfterNeg = await dbBill.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, "ship_w3_neg_1");
  assert.equal(shipAfterNeg?.shippingCostFen, 380, "Day-2 standalone -120 fen adjustment must settle YT999 to 380 fen");
  await assert.rejects(
    () =>
      billCloud.invoke("admin.reconcileDouyinShippingBills", {
        bills: [{ trackingNo: "YT999", totalCostFen: -500, billKey: "YT999|id:d3_over" }],
      }),
    /净运费为负/,
  );
});

// ============================================================================
// Extreme Page-JSON Optimization: Page-Size Upgrade + Watermark Cutoff + Batch Card + Same-Page Reuse + Overflow Verdict
// ============================================================================
test("Page-JSON optimization: overflow evaluator, time-bounds, watermark fail-closed, syncCursors, batch lookup & same-page reuse", async () => {
  // 1. evaluatePageCaptureOverflow
  const vOk = evaluatePageCaptureOverflow({
    endpoint: "orderList",
    totalReported: 120,
    capturedCount: 120,
    maxPages: 50,
    truncated: false,
    stopReason: "completed",
  });
  assert.equal(vOk.overflow, false);
  assert.equal(vOk.recommendedMode, "page_json");

  const vWatermarkOk = evaluatePageCaptureOverflow({
    endpoint: "aftersaleList",
    totalReported: 1733,
    capturedCount: 100,
    maxPages: 30,
    truncated: false,
    stopReason: "watermark_reached",
  });
  assert.equal(vWatermarkOk.overflow, false, "Clean watermark stop with small incremental batch must stay in page_json mode even when historical total is 1733");

  const vTruncated = evaluatePageCaptureOverflow({
    endpoint: "orderList",
    totalReported: 950,
    capturedCount: 950,
    maxPages: 50,
    truncated: true,
    stopReason: "max_pages_reached",
  });
  assert.equal(vTruncated.overflow, true);
  assert.equal(vTruncated.recommendedMode, "scheduled_csv");

  // 2. extractCaptureItemTimeBounds
  const bounds = extractCaptureItemTimeBounds({
    data: {
      total: 1733,
      items: [
        { after_sale_info: { apply_time: 1_796_700_000, update_time: 1_796_787_391 } },
        { after_sale_info: { apply_time: 1_796_647_000_000 } }, // ms input
      ],
    },
  });
  assert.equal(bounds.total, 1733);
  assert.equal(bounds.count, 2);
  assert.equal(bounds.parsedCount, 2);
  assert.equal(bounds.maxSec, 1_796_787_391);
  assert.equal(bounds.minSec, 1_796_647_000);

  // 3. assertValidAftersaleCapture Fail-Closed vs clean watermark_reached
  const sampleAfterBody = { data: { total: 1733, items: [{ after_sale_info: { after_sale_status: 12 }, order_info: { shop_order_id: "69590001" } }] } };
  assert.doesNotThrow(() =>
    assertValidAftersaleCapture(
      {
        pageUrl: "https://fxg.jinritemai.com/aftersale",
        finalUrl: "https://fxg.jinritemai.com/aftersale",
        authRedirected: false,
        captchaDetected: false,
        responses: [{ url: "/after_sale/pc/list", status: 200, body: sampleAfterBody }],
        pagesCaptured: 1,
        truncated: false,
        stopReason: "watermark_reached",
      },
      "测试",
    ),
  );
  assert.throws(
    () =>
      assertValidAftersaleCapture(
        {
          pageUrl: "https://fxg.jinritemai.com/aftersale",
          finalUrl: "https://fxg.jinritemai.com/aftersale",
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "/after_sale/pc/list", status: 200, body: sampleAfterBody }],
          pagesCaptured: 1,
          truncated: true,
          stopReason: "max_pages_reached",
          overflowSuggestedCsv: true,
        },
        "测试",
      ),
    /定时导出 CSV/,
  );

  // 4. DoudianEgoCdpDriver: passes preferMaxPageSize + stopBeforeEpochSec, batches card lookups, persists syncCursors
  const capturedCalls: Array<{ url: string; preferMaxPageSize?: boolean; stopBeforeEpochSec?: number; maxPages?: number }> = [];
  const cloudActions: string[] = [];
  let savedCursors: { aftersaleWatermarkSec?: number } | undefined;

  const testNowSec = Math.floor(Date.now() / 1000);
  const newerTs = testNowSec - 60;
  const driver = new DoudianEgoCdpDriver({
    initialSyncCursors: { aftersaleWatermarkSec: testNowSec - 7200 },
    onSyncCursors: (next) => { savedCursors = next; },
    cloud: {
      async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
        cloudActions.push(action);
        if (action === "admin.batchLookupOrderFulfillmentCards") {
          const ids = (payload.externalOrderIds as string[]) ?? [];
          return {
            cards: Object.fromEntries(
              ids.map((id) => [id, { found: true, externalOrderId: id, isMakingOrPast: id.endsWith("001") }]),
            ),
          } as T;
        }
        if (action === "admin.commitDouyinCsv") {
          return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 1 } as T;
        }
        return {} as T;
      },
    },
    transport: makeBaseTransport({
      async capturePassiveJson(p) {
        capturedCalls.push({
          url: p.pageUrl,
          preferMaxPageSize: p.preferMaxPageSize,
          stopBeforeEpochSec: p.stopBeforeEpochSec,
          maxPages: p.maxPages,
        });
        if (p.pageUrl.includes("aftersale")) {
          return {
            pageUrl: p.pageUrl,
            finalUrl: p.pageUrl,
            authRedirected: false,
            captchaDetected: false,
            pagesCaptured: 1,
            pageSizeObserved: 100,
            totalReported: 1733,
            newestItemEpochSec: newerTs,
            truncated: false,
            stopReason: "watermark_reached",
            responses: [
              {
                url: "/after_sale/pc/list",
                status: 200,
                body: {
                  data: {
                    total: 1733,
                    items: [
                      { after_sale_info: { after_sale_status: 6, update_time: newerTs }, order_info: { shop_order_id: "6959000100000000001" } },
                      { after_sale_info: { after_sale_status: 6, update_time: newerTs - 1000 }, order_info: { shop_order_id: "6959000100000000002" } },
                    ],
                  },
                },
              },
            ],
          };
        }
        return {
          pageUrl: p.pageUrl,
          finalUrl: p.pageUrl,
          authRedirected: false,
          captchaDetected: false,
          pagesCaptured: 1,
          pageSizeObserved: 10,
          totalReported: 0,
          truncated: false,
          stopReason: "completed",
          responses: [{ url: "/api/order/searchlist", status: 200, body: { data: [] } }],
        };
      },
    }),
  });

  const pullRes = await driver.pullOrdersAndAftersales();
  assert.equal(pullRes.aftersalesCount, 2);
  assert.deepEqual(pullRes.highRiskMakingRefunds, ["6959000100000000001"]);
  assert.equal(pullRes.overflowWarning?.overflow, false);
  assert.equal(savedCursors?.aftersaleWatermarkSec, newerTs);
  const batchLookups = cloudActions.filter((a) => a === "admin.batchLookupOrderFulfillmentCards");
  assert.equal(batchLookups.length, 1, "Multiple refunds must batch into ONE cloud lookup call");
  assert.equal(cloudActions.includes("admin.lookupOrderFulfillmentCard"), false);
  const afterCall = capturedCalls.find((c) => c.url.includes("aftersale"));
  assert.equal(afterCall?.preferMaxPageSize, true);
  assert.ok((afterCall?.stopBeforeEpochSec ?? 0) > 0);

  // 5. Same-page session reuse in runDispatchWaveWriter
  const reuseFlags: Array<boolean | undefined> = [];
  const mkGroup = (weaverNo: string, oid: string): DoudianDispatchGroupItem => ({
    weaverId: `usr_${weaverNo}`,
    weaverNo,
    doudianShopId: "D1",
    doudianAddressAlias: `D1-${weaverNo}-${weaverNo}`,
    doudianAddrSyncState: "synced",
    commaOrderIds: oid,
    unscheduledCommaOrderIds: oid,
    packages: [{ packageId: `pkg_${oid}`, externalOrderIds: [oid], skuSummary: "sasa", buyerCity: "杭州市" }],
    packageCount: 1,
    pickupScheduledCount: 0,
    earliestDeadlineAt: Date.now() + 86_400_000,
    riskLevel: "single",
    blockedReason: undefined,
  });
  await runDispatchWaveWriter(
    {
      locators: loadEffectiveLocators(),
      groups: [mkGroup("ZJ26101", "6959111111111111111"), mkGroup("ZJ26102", "6959222222222222222")],
      liveRefundedOrderIds: [],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      transport: makeBaseTransport({
        async executeOnlinePostGroup(params) {
          reuseFlags.push(params.input.reuseCurrentPage);
          const oid = params.input.targetOrderIds[0]!;
          const snap = {
            selectedOrderIds: [oid],
            matchedAddressOptions: [params.input.doudianAddressAlias],
            duplicateAddressDetected: false,
            verifiedUniqueAddressCount: 1,
            selectedAddressText: params.input.doudianAddressAlias,
            selectedCarrierText: "韵达快递",
            estimatedFreightFen: 350,
            blockingAlerts: [],
            rowRefundedOrderIds: [],
          };
          return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: true, capturedTrackingNos: [`YD${oid.slice(-6)}`] };
        },
      }),
    },
    { mode: "full_auto" },
  );
  assert.deepEqual(reuseFlags, [false, true], "First group navigates cleanly, subsequent groups reuse the open online-post tab");

  // 6. executeDispatchWave pre-check & reconcileParcelsAndBills pass adaptive pagination, watermark cutoff & 60-page caps
  const cap2Calls: Array<{ url: string; preferMaxPageSize?: boolean; stopBeforeEpochSec?: number; maxPages?: number }> = [];
  let saved2Cursors: { aftersaleWatermarkSec?: number; parcelWatermarkSec?: number; shippingBillWatermarkSec?: number } | undefined;
  const driver2 = new DoudianEgoCdpDriver({
    initialSyncCursors: {
      aftersaleWatermarkSec: testNowSec - 7200,
      parcelWatermarkSec: testNowSec - 3600,
      shippingBillWatermarkSec: testNowSec - 3600,
    },
    onSyncCursors: (next) => { saved2Cursors = next; },
    cloud: {
      async invoke<T>(action: string): Promise<T> {
        if (action === "admin.listDoudianDispatchQueue") return { groups: [] } as T;
        return {} as T;
      },
    },
    transport: makeBaseTransport({
      async capturePassiveJson(p) {
        cap2Calls.push({
          url: p.pageUrl,
          preferMaxPageSize: p.preferMaxPageSize,
          stopBeforeEpochSec: p.stopBeforeEpochSec,
          maxPages: p.maxPages,
        });
        if (p.pageUrl.includes("aftersale")) {
          return {
            pageUrl: p.pageUrl,
            finalUrl: p.pageUrl,
            authRedirected: false,
            captchaDetected: false,
            pagesCaptured: 1,
            pageSizeObserved: 100,
            totalReported: 1733,
            newestItemEpochSec: newerTs,
            truncated: false,
            stopReason: "watermark_reached",
            responses: [
              {
                url: "/after_sale/pc/list",
                status: 200,
                body: {
                  data: {
                    total: 1733,
                    items: [{ after_sale_info: { after_sale_status: 6, update_time: newerTs }, order_info: { shop_order_id: "6959000100000000099" } }],
                  },
                },
              },
            ],
          };
        }
        if (p.pageUrl.includes("parcelCenter")) {
          return {
            pageUrl: p.pageUrl,
            finalUrl: p.pageUrl,
            authRedirected: false,
            captchaDetected: false,
            pagesCaptured: 1,
            totalReported: 1,
            newestItemEpochSec: newerTs,
            truncated: false,
            stopReason: "watermark_reached",
            responses: [{ url: "/shopuser/power/getPackageList", status: 200, body: { data: { total: 1, data: [] } } }],
          };
        }
        return {
          pageUrl: p.pageUrl,
          finalUrl: p.pageUrl,
          authRedirected: false,
          captchaDetected: false,
          pagesCaptured: 1,
          totalReported: 0,
          newestItemEpochSec: newerTs,
          truncated: false,
          stopReason: "watermark_reached",
          responses: [{ url: "QuerySettlementList", status: 200, body: { code: 0, data: { list: [] } } }],
        };
      },
    }),
  });

  await driver2.executeDispatchWave({ mode: "full_auto" });
  const preDispatchAfterCall = cap2Calls.find((c) => c.url.includes("aftersale"));
  assert.equal(preDispatchAfterCall?.preferMaxPageSize, true);
  assert.equal(preDispatchAfterCall?.maxPages, 30);
  assert.ok(
    Math.abs((preDispatchAfterCall?.stopBeforeEpochSec ?? 0) - (testNowSec - 7200 - 24 * 3600)) <= 5,
    "Pre-dispatch aftersale check must apply 24h overlap watermark",
  );
  assert.equal(saved2Cursors?.aftersaleWatermarkSec, newerTs);

  await driver2.reconcileParcelsAndBills();
  const parcelRecCall = cap2Calls.find((c) => c.url.includes("parcelCenter"));
  const billRecCall = cap2Calls.find((c) => c.url.includes("merchant-shipping") || c.url.includes("settlement"));
  assert.equal(parcelRecCall?.maxPages, 60);
  assert.equal(parcelRecCall?.preferMaxPageSize, true);
  assert.ok(Math.abs((parcelRecCall?.stopBeforeEpochSec ?? 0) - (testNowSec - 3600 - 24 * 3600)) <= 5);
  assert.equal(billRecCall?.maxPages, 60);
  assert.equal(billRecCall?.preferMaxPageSize, true);
  assert.ok(Math.abs((billRecCall?.stopBeforeEpochSec ?? 0) - (testNowSec - 3600 - 24 * 3600)) <= 5);
});

test("1-stage pipelined dispatch overlaps Phase 1 with prior upload, flushes at wave end, and fails closed on upload error", async () => {
  const mkGroups = (): DoudianDispatchGroupItem[] => [
    {
      weaverId: "usr_p1",
      weaverNo: "ZJ26201",
      doudianShopId: "D1",
      doudianAddressAlias: "D1-ZJ26201-甲",
      doudianAddrSyncState: "synced",
      packageCount: 1,
      pickupScheduledCount: 0,
      unscheduledPackageCount: 1,
      riskLevel: "single",
      commaOrderIds: "6959100000000000001",
      unscheduledCommaOrderIds: "6959100000000000001",
      packages: [{ packageId: "pkg_p1", externalOrderIds: ["6959100000000000001"], skuSummary: "sasa", buyerCity: "杭州" }],
    },
    {
      weaverId: "usr_p2",
      weaverNo: "ZJ26202",
      doudianShopId: "D1",
      doudianAddressAlias: "D1-ZJ26202-乙",
      doudianAddrSyncState: "synced",
      packageCount: 1,
      pickupScheduledCount: 0,
      unscheduledPackageCount: 1,
      riskLevel: "single",
      commaOrderIds: "6959200000000000002",
      unscheduledCommaOrderIds: "6959200000000000002",
      packages: [{ packageId: "pkg_p2", externalOrderIds: ["6959200000000000002"], skuSummary: "papa", buyerCity: "苏州" }],
    },
  ];

  // Case 1: Overlap + flush at wave end
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pipe-ok-"));
  const wal1 = path.join(tmp1, "dispatch-wal.json");
  try {
    const timeline: string[] = [];
    let releaseUpload1!: () => void;
    const upload1Barrier = new Promise<void>((r) => { releaseUpload1 = r; });

    const cloud1: WorkstationCloudClient = {
      async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
        if (action === "admin.listDoudianDispatchQueue") return { groups: mkGroups() } as unknown as T;
        if (action === "admin.importDouyinLogistics") {
          const oid = (payload.rows as Array<{ externalOrderId: string }>)[0]!.externalOrderId;
          timeline.push(`upload_start:${oid}`);
          if (oid === "6959100000000000001") {
            await upload1Barrier;
          } else {
            await new Promise((r) => setTimeout(r, 20));
          }
          timeline.push(`upload_done:${oid}`);
          return { pickupScheduledUpdated: 1 } as unknown as T;
        }
        return {} as T;
      },
    };

    const driver1 = new DoudianEgoCdpDriver({
      cloud: cloud1,
      dispatchCheckpointPath: wal1,
      transport: makeBaseTransport({
        supportsPipelinedSubmitHook: true,
        async executeOnlinePostGroup({ input, beforeSubmitClick }) {
          timeline.push(`phase1:${input.weaverId}`);
          if (input.weaverId === "usr_p2") {
            assert.ok(
              !timeline.includes("upload_done:6959100000000000001"),
              "Weaver 2 Phase 1 must overlap while Weaver 1 upload is still in flight",
            );
            releaseUpload1();
          }
          await beforeSubmitClick?.();
          timeline.push(`phase3_submit:${input.weaverId}`);
          if (input.weaverId === "usr_p2") {
            assert.ok(
              timeline.includes("upload_done:6959100000000000001"),
              "Weaver 2 submit click must wait until Weaver 1 upload completes",
            );
          }
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递");
          return {
            ok: true,
            firstSnapshot: snap,
            secondSnapshot: snap,
            submitted: true,
            capturedTrackingNos: [`YD${input.targetOrderIds[0]!.slice(-6)}`],
          };
        },
      }),
    });

    const wave1 = await driver1.executeDispatchWave({ mode: "full_auto" });
    assert.equal(wave1.capturedWaybills, 2);
    assert.ok(timeline.indexOf("phase1:usr_p2") < timeline.indexOf("upload_done:6959100000000000001"));
    assert.ok(timeline.indexOf("upload_done:6959100000000000001") < timeline.indexOf("phase3_submit:usr_p2"));
    assert.ok(timeline.includes("upload_done:6959200000000000002"), "Final weaver upload must flush on wave exit");
    const cps1 = loadDispatchCheckpoints(wal1);
    assert.equal(cps1.find((c) => c.weaverId === "usr_p1")?.status, "submitted");
    assert.equal(cps1.find((c) => c.weaverId === "usr_p2")?.status, "submitted");
  } finally {
    fs.rmSync(tmp1, { recursive: true, force: true });
  }

  // Case 2: Fail-Closed when previous weaver upload rejects
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pipe-fail-"));
  const wal2 = path.join(tmp2, "dispatch-wal.json");
  try {
    let weaver2SubmitClicked = false;
    const cloud2: WorkstationCloudClient = {
      async invoke<T = unknown>(action: string): Promise<T> {
        if (action === "admin.listDoudianDispatchQueue") return { groups: mkGroups() } as unknown as T;
        if (action === "admin.importDouyinLogistics") {
          throw new Error("CLOUD_UPLOAD_TIMEOUT");
        }
        return {} as T;
      },
    };

    const driver2 = new DoudianEgoCdpDriver({
      cloud: cloud2,
      dispatchCheckpointPath: wal2,
      transport: makeBaseTransport({
        supportsPipelinedSubmitHook: true,
        async executeOnlinePostGroup({ input, beforeSubmitClick }) {
          await beforeSubmitClick?.();
          if (input.weaverId === "usr_p2") {
            weaver2SubmitClicked = true;
          }
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递");
          return {
            ok: true,
            firstSnapshot: snap,
            secondSnapshot: snap,
            submitted: true,
            capturedTrackingNos: [`YD${input.targetOrderIds[0]!.slice(-6)}`],
          };
        },
      }),
    });

    await assert.rejects(() => driver2.executeDispatchWave({ mode: "full_auto" }), /CLOUD_UPLOAD_TIMEOUT/);
    assert.equal(weaver2SubmitClicked, false, "Weaver 2 submit MUST NOT fire when Weaver 1 cloud upload failed");
    const cps2 = loadDispatchCheckpoints(wal2);
    assert.equal(cps2.find((c) => c.weaverId === "usr_p1")?.status, "pending_waybill_upload");
    assert.equal(cps2.find((c) => c.weaverId === "usr_p2"), undefined, "Weaver 2 must NOT persist submitting WAL");
  } finally {
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test("Direct-fetch wiring, 2500 overflow threshold, card prefetch reuse, and cancel_pickup_pending 30-min cooldown", async () => {
  const capKinds: Array<{ url: string; directFetchKind?: string }> = [];
  const cloudCalls: string[] = [];
  let fakeNowMs = 1_796_825_000_000;
  const recentSec = Math.floor(fakeNowMs / 1000) - 60;
  let cancelInvocations: string[] = [];
  let pendingOutcomeForFailingPkg: "cancel_failed" | "cancelled" = "cancel_failed";

  const cloud: WorkstationCloudClient = {
    async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      cloudCalls.push(action);
      if (action === "admin.batchLookupOrderFulfillmentCards") {
        const ids = (payload.externalOrderIds as string[]) ?? [];
        return {
          cards: Object.fromEntries(
            ids.map((id) => [
              id,
              { found: true, externalOrderId: id, isMakingOrPast: true, statusLabel: "制作中", weaverNo: "ZJ1", skuSummary: "s" },
            ]),
          ),
        } as T;
      }
      if (action === "admin.commitDouyinCsv") {
        return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 1 } as T;
      }
      if (action === "admin.overview") {
        return {
          aftersaleCases: [
            { packageId: "pkg_fail_cooldown", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["6959000000000000101"], trackingNo: "YD101" },
            { packageId: "pkg_ok_cancel", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["6959000000000000102"], trackingNo: "YD102" },
          ],
        } as T;
      }
      return {} as T;
    },
  };

  const egoDriver = new DoudianEgoCdpDriver({
    cloud,
    transport: makeBaseTransport({
      async capturePassiveJson(p) {
        capKinds.push({ url: p.pageUrl, directFetchKind: p.directFetchKind });
        if (p.pageUrl.includes("aftersale")) {
          return {
            pageUrl: p.pageUrl,
            finalUrl: p.pageUrl,
            authRedirected: false,
            captchaDetected: false,
            captureMethod: "direct_fetch",
            pagesCaptured: 18,
            pageSizeObserved: 100,
            totalReported: 1733,
            newestItemEpochSec: recentSec,
            truncated: false,
            stopReason: "completed",
            responses: [
              {
                url: "/after_sale/pc/list",
                status: 200,
                body: {
                  data: {
                    total: 1733,
                    items: [
                      { after_sale_info: { after_sale_status: 6, update_time: recentSec }, order_info: { shop_order_id: "6959000000000000901" } },
                      ...Array.from({ length: 1732 }, (_, idx) => ({
                        after_sale_info: { after_sale_status: 28, update_time: recentSec - 60 - idx },
                        order_info: { shop_order_id: `6959000000009${String(idx).padStart(6, "0")}` },
                      })),
                    ],
                  },
                },
              },
            ],
          };
        }
        if (p.pageUrl.includes("parcelCenter")) {
          return {
            pageUrl: p.pageUrl,
            finalUrl: p.pageUrl,
            authRedirected: false,
            captchaDetected: false,
            captureMethod: "direct_fetch",
            pagesCaptured: 1,
            totalReported: 0,
            truncated: false,
            stopReason: "completed",
            responses: [{ url: "/shopuser/power/getPackageList", status: 200, body: { data: { total: 0, list: [] } } }],
          };
        }
        if (p.pageUrl.includes("merchant-shipping")) {
          return {
            pageUrl: p.pageUrl,
            finalUrl: p.pageUrl,
            authRedirected: false,
            captchaDetected: false,
            captureMethod: "direct_fetch",
            pagesCaptured: 1,
            totalReported: 0,
            truncated: false,
            stopReason: "completed",
            responses: [{ url: "QuerySettlementList", status: 200, body: { code: 0, data: { list: [] } } }],
          };
        }
        if (p.pageUrl.includes("/ffa/g/list")) {
          return { pageUrl: p.pageUrl, finalUrl: p.pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
        }
        if (p.pageUrl.includes("address-list")) {
          return {
            pageUrl: p.pageUrl,
            finalUrl: p.pageUrl,
            authRedirected: false,
            captchaDetected: false,
            responses: [{ url: "/shopuser/tshopuser/getAfterSaleList", status: 200, body: { data: { normal_address_count: 0, list: [] } } }],
          };
        }
        return {
          pageUrl: p.pageUrl,
          finalUrl: p.pageUrl,
          authRedirected: false,
          captchaDetected: false,
          captureMethod: "direct_fetch",
          pagesCaptured: 1,
          pageSizeObserved: 200,
          totalReported: 0,
          truncated: false,
          stopReason: "completed",
          responses: [{ url: "/api/order/searchlist", status: 200, body: { data: [] } }],
        };
      },
      async cancelOnlinePostPickup({ externalOrderId }) {
        cancelInvocations.push(externalOrderId);
        if (externalOrderId.endsWith("101")) {
          return { outcome: pendingOutcomeForFailingPkg, detail: pendingOutcomeForFailingPkg === "cancel_failed" ? "未找到订单" : "已取消" };
        }
        return { outcome: "cancelled", detail: "已取消" };
      },
    }),
  });

  // 1. Verify captureEndpoint & runReadonlySixPageSweep wire directFetchKind accurately
  await egoDriver.runReadonlySixPageSweep();
  const byHint = (sub: string) => capKinds.find((x) => x.url.includes(sub))?.directFetchKind;
  assert.equal(byHint("/ffa/g/list"), undefined);
  assert.equal(byHint("address-list"), undefined);
  assert.equal(byHint("/order/list"), "orderList");
  assert.equal(byHint("aftersale"), "aftersaleList");
  assert.equal(byHint("parcelCenter"), "parcelCenter");
  assert.equal(byHint("merchant-shipping"), "shippingBill");

  // 2. Verify AutopilotEngine reuses highRiskMakingRefundCards (no duplicate batchLookup), uses 2500 overflow threshold, and enforces 30-min cooldown
  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver,
    cloud,
    nowFn: () => fakeNowMs,
  });
  try {
    cloudCalls.length = 0;
    cancelInvocations = [];
    const r1 = await engine.runOrdersAndStockCruise({ pullOnly: true });
    assert.equal(r1.orders.overflowWarning?.overflow, false, "1733 total under direct_fetch must stay under 2500 ceiling");
    assert.equal(r1.orders.captureMetrics?.aftersaleCaptureMethod, "direct_fetch");
    assert.equal(
      cloudCalls.filter((a) => a === "admin.batchLookupOrderFulfillmentCards").length,
      1,
      "AutopilotEngine must reuse prefetched cards without duplicate batchLookup",
    );
    assert.deepEqual(cancelInvocations, ["6959000000000000101", "6959000000000000102"]);

    // Run 2 within 5 minutes: pkg_fail_cooldown stays skipped, pkg_ok_cancel had cooldown cleared
    fakeNowMs += 5 * 60_000;
    cancelInvocations = [];
    await engine.runOrdersAndStockCruise({ pullOnly: true });
    assert.deepEqual(cancelInvocations, ["6959000000000000102"], "pkg_fail_cooldown must be skipped during 30-min cooldown");

    // Run 3 after 31 minutes: cooldown expired -> retries cleanly and clears once outcome === cancelled
    fakeNowMs += 26 * 60_000;
    pendingOutcomeForFailingPkg = "cancelled";
    cancelInvocations = [];
    await engine.runOrdersAndStockCruise({ pullOnly: true });
    assert.deepEqual(cancelInvocations, ["6959000000000000101", "6959000000000000102"]);
  } finally {
    engine.dispose();
  }
});

test("Workflow upgrades: shipPolicy dual/single/manual daily scheduling & 5-min desktop alert cooldown", async () => {
  let fakeNowMs = Date.parse("2026-12-10T10:35:00+08:00");
  let dispatchCalls = 0;
  let reconcileCalls = 0;
  let activePolicy: "dual" | "single" | "manual" = "dual";
  const persistedScheds: Array<{ lastReconcileDateKey?: string; lastMorningDispatchDateKey?: string; lastDispatchDateKey?: string }> = [];
  const alerts: Array<{ kind: string; title: string; message: string }> = [];

  const cloud: WorkstationCloudClient = {
    async invoke<T>(action: string): Promise<T> {
      if (action === "admin.getSettingsSnapshot") {
        return { doudian: { driver: "ego_cdp", shipPolicy: activePolicy } } as unknown as T;
      }
      return {} as T;
    },
  };
  const stubDriver = {
    driverKind: "ego_cdp" as const,
    setShouldAbort: () => {},
    async runDeltaProbe() {
      return {
        checkedAt: fakeNowMs,
        captchaDetected: true,
        authRedirected: false,
        stockUpCount: 0,
        aftersaleAuditCount: 0,
        aftersaleListTotal: 0,
        latestAftersaleId: "",
      };
    },
    async reconcileParcelsAndBills() {
      reconcileCalls++;
      return {
        driver: "ego_cdp" as const,
        newlyPickedUp: 0,
        newlySigned: 0,
        pickupScheduledOnly: 0,
        anomaliesReported: 0,
        billsReconciled: 0,
        syncedAt: fakeNowMs,
      };
    },
    async executeDispatchWave() {
      dispatchCalls++;
      return {
        driver: "ego_cdp" as const,
        dispatchedWeavers: 1,
        blockedExceptions: 1,
        capturedWaybills: 1,
        details: [{ weaverId: "w_blk", weaverNo: "ZJ1", outcome: "blocked" as const, reason: "运费超上限", trackingNos: [] }],
      };
    },
  } as unknown as DoudianEgoCdpDriver;

  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: stubDriver });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver: stubDriver,
    cloud,
    initialConfig: { autopilotEnabled: true },
    initialDailySchedule: { lastReconcileDateKey: "2026-12-10" },
    onDailySchedulePersist: (s) => persistedScheds.push(s),
    notifyDesktop: (a) => alerts.push(a),
    nowFn: () => fakeNowMs,
  });

  try {
    // 1. shipPolicy="dual": 10:35 triggers morning wave once (not twice), 15:35 triggers afternoon wave once
    await engine.syncCloudSettings();
    assert.equal((await engine.tickDailySchedule(fakeNowMs)).triggered, "dispatch");
    assert.equal(dispatchCalls, 1);
    assert.equal(persistedScheds.at(-1)?.lastMorningDispatchDateKey, "2026-12-10");
    assert.equal(persistedScheds.at(-1)?.lastDispatchDateKey, undefined);
    assert.equal((await engine.tickDailySchedule(fakeNowMs + 60_000)).triggered, "none");
    assert.equal(dispatchCalls, 1);

    // Desktop alert fired for blocked dispatch; a 2nd blocked dispatch within 5 min is suppressed by cooldown
    assert.equal(alerts.filter((a) => a.kind === "dispatch_blocked").length, 1);
    fakeNowMs += 2 * 60_000;
    await engine.executeDispatchWave();
    assert.equal(alerts.filter((a) => a.kind === "dispatch_blocked").length, 1, "5-min cooldown must suppress repeat desktop alert");

    // 15:35 triggers afternoon wave AND desktop alert (after >5 min cooldown)
    fakeNowMs = Date.parse("2026-12-10T15:35:00+08:00");
    assert.equal((await engine.tickDailySchedule(fakeNowMs)).triggered, "dispatch");
    assert.equal(persistedScheds.at(-1)?.lastDispatchDateKey, "2026-12-10");
    assert.equal(alerts.filter((a) => a.kind === "dispatch_blocked").length, 2);

    // 2. shipPolicy="manual": next day 09:35 still reconciles, 10:35 & 15:35 NEVER auto-dispatch
    activePolicy = "manual";
    await engine.syncCloudSettings();
    fakeNowMs = Date.parse("2026-12-11T09:35:00+08:00");
    assert.equal((await engine.tickDailySchedule(fakeNowMs)).triggered, "reconcile");
    assert.equal(reconcileCalls, 1);
    const beforeManual = dispatchCalls;
    assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-11T10:35:00+08:00"))).triggered, "none");
    assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-11T15:35:00+08:00"))).triggered, "none");
    assert.equal(dispatchCalls, beforeManual, "manual shipPolicy must never auto-dispatch");

    // 3. Captcha risk pause triggers desktop alert
    await engine.runDeltaProbe();
    assert.equal(alerts.filter((a) => a.kind === "risk_captcha").length, 1);
  } finally {
    engine.dispose();
  }
});

test("Autopilot Wave 6: probeRiskRecovery auto-clears riskPaused & boolean switches (desktopNotifyEnabled, autoReconcileDaily, config/probe HTTP)", async () => {
  let captchaActive = true;
  let reconcileCalls = 0;
  const alerts: Array<{ kind: string; title: string; message: string }> = [];
  const stubDriver = {
    setShouldAbort() {},
    async runDeltaProbe() {
      if (captchaActive) {
        return {
          ok: false,
          driver: "ego_cdp" as const,
          checkedAt: Date.now(),
          captchaDetected: true,
          authRedirected: false,
          hasOrderOrAftersaleChanges: false,
          hasParcelChanges: false,
          summary: "仍需滑块验证",
        };
      }
      return {
        ok: true,
        driver: "ego_cdp" as const,
        checkedAt: Date.now(),
        captchaDetected: false,
        authRedirected: false,
        hasOrderOrAftersaleChanges: false,
        hasParcelChanges: false,
        summary: "页面正常",
      };
    },
    async reconcileParcelsAndBills() {
      reconcileCalls++;
      return {
        driver: "ego_cdp" as const,
        newlyPickedUp: 0,
        newlySigned: 0,
        pickupScheduledOnly: 0,
        anomaliesReported: 0,
        billsReconciled: 0,
        syncedAt: Date.now(),
      };
    },
  } as unknown as DoudianEgoCdpDriver;

  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: stubDriver });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver: stubDriver,
    cloud: {
      async invoke<T = unknown>() {
        return {} as T;
      },
    },
    initialConfig: {
      autopilotEnabled: true,
      desktopNotifyEnabled: false,
      autoReconcileDaily: false,
      autoResumeAfterVerify: true,
    },
    notifyDesktop: (a) => alerts.push(a),
  });

  try {
    // 1. Trigger risk pause -> desktopNotifyEnabled: false suppresses desktop alert
    await engine.runDeltaProbe();
    assert.ok(engine.getSnapshot().riskPaused, "captcha should set riskPaused");
    assert.equal(alerts.length, 0, "desktopNotifyEnabled: false must suppress desktop alert");

    // 2. autoReconcileDaily: false skips 09:35 reconcile
    const skipRes = await engine.tickDailySchedule(Date.parse("2026-12-12T09:35:00+08:00"));
    assert.equal(skipRes.triggered, "none");
    assert.equal(reconcileCalls, 0);

    // 3. probeRiskRecovery while captcha still active -> stays paused
    const stillPaused = await engine.probeRiskRecovery();
    assert.equal(stillPaused.recovered, false);
    assert.ok(engine.getSnapshot().riskPaused);

    // 4. Captcha cleared -> probeRiskRecovery auto-resumes
    captchaActive = false;
    const recovered = await engine.probeRiskRecovery();
    assert.equal(recovered.recovered, true);
    assert.equal(engine.getSnapshot().riskPaused, undefined);
  } finally {
    engine.dispose();
  }

  // 5. HTTP /api/workstation/config persists new boolean flags & /api/workstation/risk-pause/probe returns 200
  const ws = createWorkstationServer({ statePath: null, queuePath: null });
  await new Promise<void>((resolve) => ws.server.listen(0, "127.0.0.1", resolve));
  const port = (ws.server.address() as net.AddressInfo).port;
  try {
    const cfgRes = await fetch(`http://127.0.0.1:${port}/api/workstation/config`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workstation-Token": ws.workstationToken,
      },
      body: JSON.stringify({
        autoCancelUnpickedRefunds: false,
        autoSkipBadAddress: false,
        autoResumeAfterVerify: false,
        autoReconcileDaily: false,
        desktopNotifyEnabled: false,
      }),
    });
    assert.equal(cfgRes.status, 200);
    const cfgJson = (await cfgRes.json()) as { ok: boolean; data: { config: Record<string, unknown> } };
    assert.equal(cfgJson.ok, true);
    assert.equal(cfgJson.data.config.autoCancelUnpickedRefunds, false);
    assert.equal(cfgJson.data.config.autoSkipBadAddress, false);
    assert.equal(cfgJson.data.config.autoResumeAfterVerify, false);
    assert.equal(cfgJson.data.config.autoReconcileDaily, false);
    assert.equal(cfgJson.data.config.desktopNotifyEnabled, false);

    const probeRes = await fetch(`http://127.0.0.1:${port}/api/workstation/risk-pause/probe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workstation-Token": ws.workstationToken,
      },
      body: "{}",
    });
    assert.equal(probeRes.status, 200);
    const probeJson = (await probeRes.json()) as { ok: boolean; data: { recovered: boolean; snapshot: Record<string, unknown> } };
    assert.equal(probeJson.ok, true);
    assert.equal(probeJson.data.recovered, true, "not paused -> probeRiskRecovery reports recovered: true");
    assert.ok(probeJson.data.snapshot && typeof probeJson.data.snapshot === "object");
  } finally {
    await new Promise<void>((resolve) => ws.server.close(() => resolve()));
    ws.closeTransport();
    ws.wsHub.closeAll();
  }
});

test("Anti-captcha stock cruise guard: skips on delta short-circuit, enforces 60m cooldown, caps blind previewOnline probes & 6h negative cache", async () => {
  const previewCalls: string[] = [];
  let nowMs = 1_765_000_000_000;
  const shelfProducts = Array.from({ length: 8 }, (_, idx) => ({
    product_id: `P_BLIND_${idx + 1}`,
    name: `在售商品 ${idx + 1}`,
    status: 0,
  }));

  const transport: EgoBrowserTransport = {
    async capturePassiveJson({ pageUrl }) {
      return {
        pageUrl,
        finalUrl: pageUrl,
        authRedirected: false,
        captchaDetected: false,
        responses: [
          {
            url: "https://fxg.jinritemai.com/product/tproduct/list",
            status: 200,
            body: { data: shelfProducts },
          },
        ],
      };
    },
    async fetchProductSkuPreview(productId) {
      previewCalls.push(productId);
      return {
        ok: true,
        productId,
        body: {
          code: 0,
          data: {
            product_id: productId,
            req_token: "tok",
            spec_prices: [{ id: `SKU_${productId}`, code: `OTHER_${productId}`, stock_num: 10, sku_type: 0, spec_detail_ids: [1], price: 5800 }],
          },
        },
      };
    },
    async executeDirectStockUpdate() {
      return { ok: true, skuCode: "X", previousStock: 10, readbackStock: 10 };
    },
    async executeOnlinePostGroup() {
      throw new Error("not used");
    },
    async executeCloneListing() {
      throw new Error("not used");
    },
    async executeStockDrawerUpdate() {
      throw new Error("not used");
    },
    async cancelOnlinePostPickup() {
      throw new Error("not used");
    },
    async executeAddressModalPrefill() {
      throw new Error("not used");
    },
  };

  const driver = new DoudianEgoCdpDriver({
    transport,
    previewPacingMs: 0,
    maxBlindPreviewProbes: 3,
    nowFn: () => nowMs,
  });

  // 1) Non-whitelisted unmapped SKU must trigger ZERO blind previewOnline calls
  const rNonWhitelist = await driver.syncProductSafeStocks([
    { skuCode: "UNMAPPED-NON-WL", targetStock: 5, allowAutoIncrease: false },
  ]);
  assert.equal(previewCalls.length, 0, "Non-whitelisted unmapped SKU must not blind-scan previewOnline");
  assert.equal(rNonWhitelist.details[0]?.action, "skipped_not_found");

  // 2) Whitelisted unmapped SKU must stop at maxBlindPreviewProbes (3) instead of scanning all 8 products
  const rCapped = await driver.syncProductSafeStocks([
    { skuCode: "UNMAPPED-WL-CAP", targetStock: 5, allowAutoIncrease: true },
  ]);
  assert.equal(previewCalls.length, 3, "Blind previewOnline scan must cap at maxBlindPreviewProbes=3");
  assert.match(rCapped.details[0]?.message ?? "", /防风控上限/);

  // 3) Small shop (2 products) exhausts full scan cleanly -> caches negative miss for 6h so 2nd call sends 0 previews
  previewCalls.length = 0;
  const smallTransport: EgoBrowserTransport = {
    ...transport,
    async capturePassiveJson({ pageUrl }) {
      return {
        pageUrl,
        finalUrl: pageUrl,
        authRedirected: false,
        captchaDetected: false,
        responses: [
          {
            url: "https://fxg.jinritemai.com/product/tproduct/list",
            status: 200,
            body: { data: shelfProducts.slice(0, 2) },
          },
        ],
      };
    },
  };
  const smallDriver = new DoudianEgoCdpDriver({
    transport: smallTransport,
    previewPacingMs: 0,
    maxBlindPreviewProbes: 3,
    nowFn: () => nowMs,
  });
  await smallDriver.syncProductSafeStocks([{ skuCode: "NO-SUCH-SKU", targetStock: 5, allowAutoIncrease: true }]);
  assert.equal(previewCalls.length, 2, "First scan probes the 2 shelf products");
  await smallDriver.syncProductSafeStocks([{ skuCode: "NO-SUCH-SKU", targetStock: 5, allowAutoIncrease: true }]);
  assert.equal(previewCalls.length, 2, "Second scan within 6h must hit negative cache and send 0 previewOnline requests");

  // 4) AutopilotEngine.syncOrders skips runSafeStockCruise on deltaProbeShortCircuited & enforces 60m cooldown
  let stockSyncCalls = 0;
  let shortCircuitNext = true;
  const mockAdapter = {
    driverKind: "ego_cdp" as const,
    setActiveDriver() {},
    async pullOrdersAndAftersales() {
      return {
        driver: "ego_cdp" as const,
        ordersCount: shortCircuitNext ? 0 : 1,
        aftersalesCount: 0,
        skippedClosedAftersales: 0,
        highRiskMakingRefunds: [],
        captureMetrics: {
          orderPagesCaptured: shortCircuitNext ? 0 : 1,
          aftersalePagesCaptured: shortCircuitNext ? 0 : 1,
          deltaProbeShortCircuited: shortCircuitNext,
          durationMs: 200,
        },
      };
    },
    async syncProductSafeStocks() {
      stockSyncCalls++;
      return { driver: "ego_cdp" as const, updated: 0, skippedAligned: 0, readbackMismatches: [], details: [] };
    },
    async executeDispatchWave() {
      return { driver: "ego_cdp" as const, dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 0, details: [] };
    },
    async reconcileParcelsAndBills() {
      return { driver: "ego_cdp" as const, newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 };
    },
    async createProductFromTemplate() {
      return { ok: false, driver: "ego_cdp" as const, skuCode: "X", fallbackToXlsx: true };
    },
  };
  const mockCloud: WorkstationCloudClient = {
    async invoke(action) {
      if (action === "admin.liveSafeStockPlan") return { "TZ-SASA-01": { readyStock: 2, craftCapacity: 3, totalSafeQty: 5 } } as never;
      if (action === "admin.overview") return { currentMonthSalesFen: 0 } as never;
      if (action === "admin.listCatalogStudioAssets") return { styles: [], products: [] } as never;
      if (action === "admin.getSettings") return { dispatch: { douyinHorizonDays: 5 }, entity: {} } as never;
      return {} as never;
    },
  };
  const engine = new WorkstationAutopilotEngine({
    adapter: mockAdapter as unknown as SalesChannelAdapter,
    egoDriver: smallDriver,
    cloud: mockCloud,
    nowFn: () => nowMs,
    initialConfig: { enableAutoStockCruise: true, autoCancelUnpickedRefunds: false },
  });

  // Delta short-circuited -> must NOT run stock cruise
  const rSkip = await engine.runOrdersAndStockCruise();
  assert.equal(rSkip.stock, undefined, "Delta short-circuit must skip automatic stock cruise");
  assert.equal(stockSyncCalls, 0);

  // Real order arrived -> runs stock cruise once
  shortCircuitNext = false;
  const rRun = await engine.runOrdersAndStockCruise();
  assert.ok(rRun.stock, "Real order delta should trigger stock cruise");
  assert.equal(stockSyncCalls, 1);

  // Another order arrives 20 minutes later -> still inside 60m cooldown, must skip stock cruise
  nowMs += 20 * 60_000;
  const rCool = await engine.runOrdersAndStockCruise();
  assert.equal(rCool.stock, undefined, "Second tick within 60m cooldown must skip automatic stock cruise");
  assert.equal(stockSyncCalls, 1);

  // After 61 minutes total -> allowed again
  nowMs += 41 * 60_000;
  const rAfter = await engine.runOrdersAndStockCruise();
  assert.ok(rAfter.stock, "After 60m cooldown, automatic stock cruise runs again");
  assert.equal(stockSyncCalls, 2);
});

test("Anti-storm hardening: daily 3-attempt cap, updateConfig no-op, riskPaused persistence, Frontier todo_num=0 filter & expanded captcha classifier", async () => {
  // 1) Expanded captcha classifier catches non-standard WAF / captcha errors with 0 retries
  assert.equal(classifyTaskError("CAPTCHA challenge popped"), "captcha");
  assert.equal(classifyTaskError("触发人机验证，请完成验证"), "captcha");
  assert.equal(classifyTaskError("HTTP 429 bdturing verify_center 400012"), "captcha");
  assert.equal(classifyTaskError("HTTP_403 blocked"), "captcha");

  // 2) Frontier todo_num=0 must NOT classify as aftersale_alert
  const zeroTodo = classifyFrontierPayloadEvents({
    "230001": [{ todo_desc: "待处理售后退款", todo_num: 0 }],
  });
  assert.equal(zeroTodo[0]?.kind, "todo_update", "todo_num=0 must classify as todo_update, not aftersale_alert");
  const posTodo = classifyFrontierPayloadEvents({
    "230001": [{ todo_desc: "待处理售后退款", todo_num: 2 }],
  });
  assert.equal(posTodo[0]?.kind, "aftersale_alert", "todo_num>0 should trigger aftersale_alert");

  // 3) stateStore persists and restores riskPaused across restarts
  const tmpStatePath = path.join(os.tmpdir(), `wxtz-risk-persist-${Date.now()}.json`);
  try {
    saveWorkstationState(tmpStatePath, {
      config: { autopilotEnabled: true },
      riskPaused: { kind: "captcha", reason: "CAPTCHA_REQUIRED: test", pausedAt: 1_765_000_000_000 },
    });
    const loaded = loadWorkstationState(tmpStatePath);
    assert.equal(loaded.riskPaused?.kind, "captcha");
    assert.equal(loaded.riskPaused?.reason, "CAPTCHA_REQUIRED: test");
  } finally {
    try { fs.rmSync(tmpStatePath, { force: true }); } catch {}
  }

  // 4) Daily clock caps failed attempts at 3 per CST day (5m -> 15m -> 30m) and resets next day
  let failAttempts = 0;
  const failingAdapter = {
    driverKind: "ego_cdp" as const,
    setActiveDriver() {},
    async pullOrdersAndAftersales() {
      return { driver: "ego_cdp" as const, ordersCount: 0, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [] };
    },
    async syncProductSafeStocks() {
      return { driver: "ego_cdp" as const, updated: 0, skippedAligned: 0, readbackMismatches: [], details: [] };
    },
    async executeDispatchWave() {
      return { driver: "ego_cdp" as const, dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 0, details: [] };
    },
    async reconcileParcelsAndBills() {
      failAttempts++;
      throw new Error("network timeout 504");
    },
    async createProductFromTemplate() {
      return { ok: false, driver: "ego_cdp" as const, skuCode: "X", fallbackToXlsx: true };
    },
  };
  const noopTransport: EgoBrowserTransport = {
    async capturePassiveJson({ pageUrl }) {
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
    },
    async executeOnlinePostGroup() { throw new Error("unused"); },
    async executeCloneListing() { throw new Error("unused"); },
    async executeStockDrawerUpdate() { throw new Error("unused"); },
    async cancelOnlinePostPickup() { throw new Error("unused"); },
    async executeAddressModalPrefill() { throw new Error("unused"); },
  };
  const egoDriver = new DoudianEgoCdpDriver({ transport: noopTransport });
  let persistCalls = 0;
  const eng = new WorkstationAutopilotEngine({
    adapter: failingAdapter as unknown as SalesChannelAdapter,
    egoDriver,
    initialConfig: { autopilotEnabled: true, reconcileTimeCst: "09:30", dispatchTimeCst: "15:30" },
    onConfigPersist: () => { persistCalls++; },
  });
  try {
    // 5) No-op updateConfig must NOT persist or log redundant updates
    const logsBefore = eng.getSnapshot().recentLogs.length;
    eng.updateConfig({ autopilotEnabled: true, reconcileTimeCst: "09:30" });
    assert.equal(persistCalls, 0, "Identical updateConfig must not persist");
    assert.equal(eng.getSnapshot().recentLogs.length, logsBefore, "Identical updateConfig must not log");

    const day1 = Date.parse("2026-12-10T09:35:00+08:00");
    await assert.rejects(() => eng.tickDailySchedule(day1), /network timeout 504/);
    assert.equal(failAttempts, 1);
    assert.equal((await eng.tickDailySchedule(day1 + 60_000)).triggered, "none");
    await assert.rejects(() => eng.tickDailySchedule(day1 + 5 * 60_000), /network timeout 504/);
    assert.equal(failAttempts, 2);
    assert.equal((await eng.tickDailySchedule(day1 + 10 * 60_000)).triggered, "none");
    await assert.rejects(() => eng.tickDailySchedule(day1 + 20 * 60_000), /network timeout 504/);
    assert.equal(failAttempts, 3);
    // 4th attempt same CST day (even hours later) must NOT fire again
    assert.equal((await eng.tickDailySchedule(day1 + 4 * 3600_000)).triggered, "none");
    assert.equal(failAttempts, 3);
    // Next CST day resets cap
    const day2 = Date.parse("2026-12-11T09:35:00+08:00");
    await assert.rejects(() => eng.tickDailySchedule(day2), /network timeout 504/);
    assert.equal(failAttempts, 4);
  } finally {
    eng.dispose();
  }
});

test("Safeguards & Digital Twin Auto-WAF E2E: local-DB write firewall, outbound rate limiter, redacted blackbox forensics & HTTP /risk-incidents", async () => {
  // 1) Local-DB-to-Live-Doudian Write Firewall
  for (const action of ["dispatch_submit", "cancel_pickup", "stock_update", "product_clone"] as const) {
    assert.throws(
      () =>
        assertLiveDoudianWriteAllowed({
          cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
          doudianOrigin: "https://fxg.jinritemai.com",
          action,
        }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
      `Local DB must hard-block ${action} against real fxg.jinritemai.com`,
    );
    // Allowed when targeting Digital Twin on loopback
    assert.doesNotThrow(() =>
      assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
        doudianOrigin: "http://127.0.0.1:3905",
        action,
      }),
    );
    // Allowed when targeting production CloudBase + real Doudian
    assert.doesNotThrow(() =>
      assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: "https://gengduomi-d2gx44r3jda1fb1c4-1440904924.ap-shanghai.app.tcloudbase.com/wxtz-api",
        doudianOrigin: "https://fxg.jinritemai.com",
        action,
      }),
    );
  }

  // 2) Deterministic Global Outbound Rate Limiter (10s burst, 60s window & heavy goods 60s cap)
  let clock = 1_770_000_000_000;
  let totalSleptMs = 0;
  const limiter = new DoudianOutboundLimiter(
    { maxPer10s: 3, maxPer60s: 6, maxHeavyGoodsPer60s: 2 },
    {
      nowFn: () => clock,
      sleepFn: async (ms: number) => {
        totalSleptMs += ms;
        clock += ms;
      },
    },
  );
  for (let i = 0; i < 3; i++) {
    const r = await limiter.acquire("/api/order/searchlist");
    assert.equal(r.waitedMs, 0);
  }
  const r4 = await limiter.acquire("/api/order/searchlist");
  assert.ok(r4.waitedMs >= 10_000, `4th call in 10s window must sleep >= 10000ms, got ${r4.waitedMs}`);
  await limiter.acquire("/product/tproduct/previewOnline");
  await limiter.acquire("/product/tproduct/previewOnline");
  const rHeavy3 = await limiter.acquire("/product/tproduct/previewOnline");
  assert.ok(rHeavy3.waitedMs > 0 && totalSleptMs >= 50_000, "3rd heavy goods call in 60s must sleep until 60s heavy window frees");

  // 3) Live Digital Twin Auto-WAF: unthrottled burst trips 400012 + bdturing-verify + cross-endpoint contagion, solve clears it
  const twin = await startDoudianDigitalTwin({ host: "127.0.0.1", port: 0 });
  const tmpIncDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-forensics-e2e-"));
  const wsServer = createWorkstationServer({
    port: 0,
    host: "127.0.0.1",
    statePath: null,
    queuePath: null,
    dispatchCheckpointPath: null,
    incidentsDir: tmpIncDir,
    doudianOrigin: "https://fxg.jinritemai.com",
    initialConfig: {
      cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
      cloudAdminToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.fakeSecretSig",
    },
    transport: {
      async capturePassiveJson({ pageUrl }) {
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: true,
          responses: [],
        };
      },
      async runDeltaProbe() {
        return {
          ok: false,
          checkedAt: Date.now(),
          durationMs: 12,
          authRedirected: false,
          captchaDetected: true,
          stockUpOrders: 0,
          aftersaleWaitAuditCount: 0,
          aftersalePlatformAutoCount: 0,
          aftersaleAggregateTotal: 0,
          parcelTotal: 0,
          parcelAnomalyCount: 0,
          reason: "CAPTCHA_REQUIRED: 13812345678 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.sig123 __token=secret_abc",
        };
      },
      async executeOnlinePostGroup() { throw new Error("should be blocked by firewall"); },
      async executeCloneListing() { throw new Error("should be blocked by firewall"); },
      async executeStockDrawerUpdate() { throw new Error("should be blocked by firewall"); },
      async cancelOnlinePostPickup() { throw new Error("should be blocked by firewall"); },
      async executeAddressModalPrefill() { throw new Error("unused"); },
    },
  });
  await new Promise<void>((resolve, reject) => {
    wsServer.server.once("error", reject);
    wsServer.server.listen(0, "127.0.0.1", () => resolve());
  });

  try {
    const wsAddr = wsServer.server.address() as net.AddressInfo;
    const wsPort = wsAddr.port;

    // Engine firewall must hard-block real dispatch on local DB
    await assert.rejects(
      () => wsServer.engine.executeDispatchWave({ mode: "full_auto" }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
    );

    // Enable Digital Twin Auto-WAF (max 4 reqs/10s, 2 heavy goods/60s)
    const cfgResp = await fetch(`${twin.origin}/__chaos/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        autoWaf: { enabled: true, maxReqPer10s: 4, maxReqPer60s: 20, maxHeavyGoodsPer60s: 2, crossEndpointContagionMs: 60_000 },
      }),
    });
    assert.equal(cfgResp.status, 200);

    for (let i = 0; i < 4; i++) {
      const okRes = await fetch(`${twin.origin}/api/order/tabcnt?tab=stock_up`);
      const okBody = (await okRes.json()) as { code?: number };
      assert.equal(okBody.code, 0, `Call ${i + 1}/4 within 10s budget must pass`);
      wsServer.forensics.recordFlight({
        ts: Date.now(),
        method: "GET",
        path: sanitizeDoudianUrlPath("/api/order/tabcnt?tab=stock_up&__token=secret_tok_999&mobile=13812345678"),
        status: okRes.status,
        durationMs: 12,
        bizCode: "0",
        riskKind: "ok",
      });
    }

    // 5th call in 10s trips auto-WAF with bdturing-verify header & code 400012
    const tripRes = await fetch(`${twin.origin}/api/order/tabcnt?tab=stock_up`);
    const tripHeader = tripRes.headers.get("bdturing-verify");
    const tripBody = (await tripRes.json()) as { code?: number; verify_type?: string };
    assert.ok(tripHeader && tripHeader.includes("slide"), "5th burst call must emit bdturing-verify header");
    assert.equal(tripBody.code, 400012);

    // Cross-endpoint contagion must also block /api/order/searchlist immediately
    const contRes = await fetch(`${twin.origin}/api/order/searchlist?page=0&pageSize=20`);
    const contBody = (await contRes.json()) as { code?: number };
    assert.equal(contBody.code, 400012, "Cross-endpoint contagion must block other endpoints until solved");

    const stateAfterTrip = (await (await fetch(`${twin.origin}/__chaos/state`)).json()) as {
      wafMetrics: { contagionActive: boolean; autoWafTriggeredCount: number; lastAutoWafReason: string };
    };
    assert.equal(stateAfterTrip.wafMetrics.contagionActive, true);
    assert.ok(stateAfterTrip.wafMetrics.autoWafTriggeredCount >= 2);
    assert.match(stateAfterTrip.wafMetrics.lastAutoWafReason, /auto_waf_10s_burst/);

    // Solve captcha clears contagion on Twin
    await fetch(`${twin.origin}/__chaos/captcha/solve`, { method: "POST" });
    const afterSolve = (await (await fetch(`${twin.origin}/api/order/tabcnt?tab=stock_up`)).json()) as { code?: number };
    assert.equal(afterSolve.code, 0, "Traffic must resume cleanly after captcha solve");

    // 4) Blackbox Risk Forensics persistence via real public runOrdersAndStockCruise -> captcha -> setRiskPause
    await assert.rejects(
      () => wsServer.engine.runOrdersAndStockCruise({ pullOnly: true, forceFull: true }),
      /CAPTCHA_REQUIRED/,
    );
    const pausedSnap = wsServer.engine.getSnapshot();
    assert.ok(pausedSnap.riskPaused?.incidentId, "captcha pause must automatically create and attach incidentId");
    // Also verify redactSensitiveText directly on mixed JWT + phone + __token + 19-digit order ID
    const redactedSample = redactSensitiveText(
      "CAPTCHA_REQUIRED: 13812345678 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.sig123 __token=secret_abc order=6926100100001090012",
    );
    assert.equal(redactedSample.includes("13812345678"), false, "Raw phone must be redacted");
    assert.equal(redactedSample.includes("secret_abc"), false, "Raw __token must be redacted");
    assert.equal(redactedSample.includes("sig123"), false, "Raw JWT must be redacted");
    assert.equal(redactedSample.includes("6926100100001090012"), true, "19-digit order ID must stay intact");

    // Verify unauthorized request is rejected
    const unauthRes = await fetch(`http://127.0.0.1:${wsPort}/api/workstation/risk-incidents`);
    assert.equal(unauthRes.status, 401);

    // Verify authorized request returns redacted incident with flightLog & stats
    const incRes = await fetch(`http://127.0.0.1:${wsPort}/api/workstation/risk-incidents?limit=10`, {
      headers: { "X-Workstation-Token": wsServer.workstationToken },
    });
    assert.equal(incRes.status, 200);
    const incJson = (await incRes.json()) as {
      ok: boolean;
      data: { incidents: Array<{ incidentId: string; triggeredAt: number; reason: string; stats: { reqLast60s: number }; recentRequests: Array<{ path: string }>; resolvedAt?: number; recoveryMethod?: string }> };
    };
    assert.equal(incJson.ok, true);
    assert.equal(incJson.data.incidents.length, 1);
    const inc = incJson.data.incidents[0]!;
    assert.ok(inc.triggeredAt > 0, "triggeredAt timestamp must be set");
    assert.equal(inc.stats.reqLast60s, 4);
    assert.equal(inc.recentRequests.length, 4);

    // Verify strict zero-leak on disk (index.jsonl + JSON file)
    const indexPath = path.join(tmpIncDir, "index.jsonl");
    assert.equal(fs.existsSync(indexPath), true, "index.jsonl must be written");
    const serialized = JSON.stringify(inc);
    assert.equal(serialized.includes("13812345678"), false, "Raw phone must be redacted");
    assert.equal(serialized.includes("secret_abc"), false, "Raw __token must be redacted");
    assert.equal(serialized.includes("fakeSecretSig"), false, "cloudAdminToken must never appear in incident");
    assert.equal(serialized.includes("sig123"), false, "Raw JWT must be redacted");
    assert.equal(inc.recentRequests[0]!.path.includes("secret_tok_999"), false, "Sanitized URL path must strip __token");
    assert.equal(redactSensitiveText("tel 13988887777 order 6926100100001090012").includes("6926100100001090012"), true, "19-digit order ID must stay intact");

    // Verify resolution closure on clearRiskPause
    wsServer.engine.clearRiskPause("manual_resume");
    const incAfterRes = await fetch(`http://127.0.0.1:${wsPort}/api/workstation/risk-incidents?limit=10`, {
      headers: { "X-Workstation-Token": wsServer.workstationToken },
    });
    const incAfterJson = (await incAfterRes.json()) as {
      data: { incidents: Array<{ resolvedAt?: number; recoveryMethod?: string }> };
    };
    assert.ok(incAfterJson.data.incidents[0]?.resolvedAt, "clearRiskPause must stamp resolvedAt");
    assert.equal(incAfterJson.data.incidents[0]?.recoveryMethod, "manual_resume");
  } finally {
    await new Promise<void>((resolve) => wsServer.server.close(() => resolve()));
    wsServer.closeTransport();
    wsServer.wsHub.closeAll();
    await twin.close();
    try { fs.rmSync(tmpIncDir, { recursive: true, force: true }); } catch {}
  }
});

test("Code-health P0 regressions: incidentId restart persistence, unified redaction (wxtzrt/pair/address), and autoSkipBadAddress=false abort", async () => {
  // 1) Unified redaction covers wxtzrt_*, wxtz-pair:*, Chinese street address, JWT, phone, and preserves 19-digit order ID
  const raw =
    "token=wxtzrt_secret123 pair=wxtz-pair:ABCDEF123456 addr=浙江省嘉兴市南湖区凌公塘路88号 tel=13812345678 order=6926100100001090012";
  const redacted = redactSensitiveText(raw);
  assert.equal(redacted.includes("wxtzrt_secret123"), false, "wxtzrt_* refresh token must be redacted");
  assert.equal(redacted.includes("wxtz-pair:ABCDEF123456"), false, "wxtz-pair:* pairing code must be redacted");
  assert.equal(redacted.includes("凌公塘路88号"), false, "Chinese street address must be redacted");
  assert.equal(redacted.includes("13812345678"), false, "Mobile phone must be redacted");
  assert.equal(redacted.includes("6926100100001090012"), true, "19-digit order ID must stay intact");

  // 2) riskPaused.incidentId persists across stateStore save/load
  const tmpState = path.join(os.tmpdir(), `wxtz-inc-persist-${Date.now()}.json`);
  try {
    saveWorkstationState(tmpState, {
      config: { autopilotEnabled: true },
      riskPaused: { kind: "captcha", reason: "CAPTCHA_REQUIRED: test", pausedAt: 1_770_000_000_000, incidentId: "inc_persist_01" },
    });
    const loaded = loadWorkstationState(tmpState);
    assert.equal(loaded.riskPaused?.incidentId, "inc_persist_01");
  } finally {
    try { fs.rmSync(tmpState, { force: true }); } catch {}
  }

  // 3) autoSkipBadAddress=false aborts entire dispatch wave when any target weaver has unsynced address
  let adapterDispatchCalled = 0;
  const mockAdapter = {
    driverKind: "ego_cdp" as const,
    setActiveDriver() {},
    async pullOrdersAndAftersales() {
      return { driver: "ego_cdp" as const, ordersCount: 0, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [] };
    },
    async syncProductSafeStocks() {
      return { driver: "ego_cdp" as const, updated: 0, skippedAligned: 0, readbackMismatches: [], details: [] };
    },
    async executeDispatchWave() {
      adapterDispatchCalled++;
      return { driver: "ego_cdp" as const, dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
    },
    async reconcileParcelsAndBills() {
      return { driver: "ego_cdp" as const, newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 };
    },
    async createProductFromTemplate() {
      return { ok: false, driver: "ego_cdp" as const, skuCode: "X", fallbackToXlsx: true };
    },
  };
  const noopTransport: EgoBrowserTransport = {
    async capturePassiveJson({ pageUrl }) {
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
    },
    async executeOnlinePostGroup() { throw new Error("unused"); },
    async executeCloneListing() { throw new Error("unused"); },
    async executeStockDrawerUpdate() { throw new Error("unused"); },
    async cancelOnlinePostPickup() { throw new Error("unused"); },
    async executeAddressModalPrefill() { throw new Error("unused"); },
  };
  const mockCloud: WorkstationCloudClient = {
    async invoke(action) {
      if (action === "admin.listDoudianDispatchQueue") {
        return {
          groups: [
            { weaverId: "usr_ok", weaverNo: "W01", weaverName: "织女甲", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-W01-织女甲", orderNos: ["6926100100001090012"], packageIds: ["pkg_1"] },
            { weaverId: "usr_bad", weaverNo: "W02", weaverName: "织女乙", doudianAddrSyncState: "pending_sync", doudianAddressAlias: "", blockedReason: "未同步抖店地址", orderNos: ["6926100100001090025"], packageIds: ["pkg_2"] },
          ],
        } as never;
      }
      return {} as never;
    },
  };
  const eng = new WorkstationAutopilotEngine({
    adapter: mockAdapter as unknown as SalesChannelAdapter,
    egoDriver: new DoudianEgoCdpDriver({ transport: noopTransport }),
    cloud: mockCloud,
    initialConfig: { autoSkipBadAddress: false },
  });
  try {
    const res = await eng.executeDispatchWave({ mode: "full_auto" });
    assert.equal(adapterDispatchCalled, 0, "autoSkipBadAddress=false must abort wave before dispatching other weavers");
    assert.equal(res.dispatchedWeavers, 0);
    assert.ok(res.blockedExceptions >= 1);
  } finally {
    eng.dispose();
  }
});

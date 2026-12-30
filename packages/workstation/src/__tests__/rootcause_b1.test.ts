import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toOutboundDoudianOrderId, type DoudianDispatchGroupItem } from "@wxtz/shared";
import {
  BrowserSession,
  DispatchWalStuckError,
  DoudianEgoCdpDriver,
  SalesChannelAdapter,
  WorkstationAutopilotEngine,
  createEgoCliTransport,
  loadDispatchCheckpoints,
  loadEffectiveLocators,
  processRpcBookingResult,
  removeDispatchCheckpoint,
  runDispatchWaveWriter,
  upsertDispatchCheckpoint,
  type BrowserLockToken,
  type CloneListingExecutionResult,
  type DispatchGroupExecutionResult,
  type DispatchPageSnapshot,
  type EgoBrowserTransport,
  type PassiveCaptureResult,
} from "../index.ts";
import { toCancelPickupOutcome, toDispatchExecutionOutcome, toStockWriteOutcome } from "../ego/bookingOutcome.ts";
import { failedOutcome, okOutcome, unknownOutcome } from "../outcome.ts";
import { makeMockCloud } from "./_helpers.ts";

const stubCloneListing = async (): Promise<CloneListingExecutionResult> => ({
  ok: true,
  mode: "SaveDraft",
  readback: {
    title: "",
    skuCodes: [],
    pricesFen: [],
    stocks: [],
    mainImages: [],
    detailImages: [],
  } as unknown as CloneListingExecutionResult["readback"],
  checkPassed: true,
  checkMessages: [],
});

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeEgoBin(dir: string, scriptBody: string): string {
  const binPath = path.join(dir, "fake-ego.cjs");
  fs.writeFileSync(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return binPath;
}

function makeDispatchGroup(orderIds: string[], weaverId = "usr_w1", weaverNo = "ZJ26108"): DoudianDispatchGroupItem {
  const comma = orderIds.join(",");
  return {
    weaverId,
    weaverNo,
    weaverName: "林姨",
    doudianAddressAlias: `D1-${weaverNo}-林姨`,
    commaOrderIds: comma,
    unscheduledCommaOrderIds: comma,
    packages: orderIds.map((oid, idx) => ({
      packageId: `pkg_${idx + 1}`,
      externalOrderIds: [oid],
      status: "ready_to_ship",
      qty: 1,
    })),
    totalQty: orderIds.length,
    hasUrgent: false,
  } as unknown as DoudianDispatchGroupItem;
}

function makePassSnapshots(orderIds: string[], carrierText = "圆通快递"): {
  firstSnapshot: DispatchPageSnapshot;
  secondSnapshot: DispatchPageSnapshot;
} {
  const snap: DispatchPageSnapshot = {
    selectedOrderIds: orderIds,
    matchedAddressOptions: ["D1-ZJ26108-林姨 浙江省杭州市西湖区文三路100号"],
    duplicateAddressDetected: false,
    selectedAddressText: "D1-ZJ26108-林姨 浙江省杭州市西湖区文三路100号",
    selectedCarrierText: carrierText,
    estimatedFreightFen: 420,
    blockingAlerts: [],
    rowRefundedOrderIds: [],
  };
  return { firstSnapshot: { ...snap }, secondSnapshot: { ...snap } };
}

function makePassiveCaptureByPatterns(
  urlPatterns: readonly string[],
  overrides?: {
    parcelRows?: Array<{ orderId: string; trackingNo: string; carrier?: string; status?: number }>;
  },
): PassiveCaptureResult {
  const joined = urlPatterns.join(" ");
  if (joined.includes("after_sale")) {
    return {
      pageUrl: "https://fxg.jinritemai.com/after_sale/pc/list",
      finalUrl: "https://fxg.jinritemai.com/after_sale/pc/list",
      responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { items: [], total: 0 } } }],
      authRedirected: false,
      captchaDetected: false,
    };
  }
  if (/settlement|bill|freight|fee|fund/i.test(joined)) {
    return {
      pageUrl: "https://fxg.jinritemai.com/ffa/morder/logistics/bills",
      finalUrl: "https://fxg.jinritemai.com/ffa/morder/logistics/bills",
      responses: [{ url: "https://fxg.jinritemai.com/api/settlement/QuerySettlementList", status: 200, body: { code: 0, data: { list: [], total: 0 } } }],
      authRedirected: false,
      captchaDetected: false,
    };
  }
  if (/parcel|deliver|package/i.test(joined)) {
    const rows = overrides?.parcelRows ?? [];
    return {
      pageUrl: "https://fxg.jinritemai.com/ffa/morder/logistics/parcel-center",
      finalUrl: "https://fxg.jinritemai.com/ffa/morder/logistics/parcel-center",
      responses: [
        {
          url: "https://fxg.jinritemai.com/shopuser/power/getPackageList",
          status: 200,
          body: {
            code: 0,
            data: {
              list: rows.map((r) => ({
                shopOrderId: r.orderId,
                orderId: r.orderId,
                orderIds: [r.orderId],
                trackNo: r.trackingNo,
                express: r.carrier ?? "yuantong",
                packageState: r.status ?? 1,
              })),
              total: rows.length,
            },
          },
        },
      ],
      authRedirected: false,
      captchaDetected: false,
    };
  }
  return {
    pageUrl: "https://fxg.jinritemai.com/ffa/morder/order/list",
    finalUrl: "https://fxg.jinritemai.com/ffa/morder/order/list",
    responses: [{ url: "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: { code: 0, data: [], total: 0 } }],
    authRedirected: false,
    captchaDetected: false,
  };
}

test("[L1-07] processRpcBookingResult marks pre-fetch aborts failed (not-sent, WAL rolls back) and post-send timeout unknown", async () => {
  const preFetchCases = [
    { ok: false, authRedirected: true, reason: "Phase 3 前页面跳转至登录页" },
    { ok: false, authRedirected: true, reason: "auth_login_page" },
    { ok: false, captchaDetected: true, reason: "vc_is_render_preflight" },
    { ok: false, captchaDetected: true, reason: "vc_is_render_during_rate_wait" },
    { ok: false, captchaDetected: true, reason: "captcha_dom_active_before_fetch" },
  ];

  for (const bookRes of preFetchCases) {
    const res = processRpcBookingResult(["ORD_L107_A"], {}, bookRes, undefined, "yuantong") as ReturnType<
      typeof processRpcBookingResult
    > & { outcome?: { status: string; reason?: string } };
    assert.equal(res.submitted, false, `expected submitted=false for ${bookRes.reason}`);
    assert.equal(res.ambiguous, false, `expected ambiguous=false for pre-fetch abort ${bookRes.reason}`);
    assert.equal(res.outcome?.status, "failed", `expected outcome.status=failed for ${bookRes.reason}`);
  }

  const timeoutRes = processRpcBookingResult(
    ["ORD_L107_A"],
    {},
    { ok: false, reason: "Phase 3 请求超时（timeout）" },
    undefined,
    "yuantong",
  ) as ReturnType<typeof processRpcBookingResult> & { outcome?: { status: string } };
  assert.equal(timeoutRes.submitted, false);
  assert.equal(timeoutRes.ambiguous, true, "post-send timeout must stay ambiguous");
  assert.equal(timeoutRes.outcome?.status, "unknown", "post-send timeout must return unknown Outcome");

  // Verify WAL rollback vs preservation via runDispatchWaveWriter hooks.
  const tmpDir = makeTempDir("wxtz-b1-l107-");
  const walPath = path.join(tmpDir, "wal.json");
  const session = new BrowserSession();
  const group = makeDispatchGroup(["ORD_L107_A"]);

  const baseTransport = (execRes: DispatchGroupExecutionResult): EgoBrowserTransport => ({
    capturePassiveJson: async ({ urlPatterns }) => makePassiveCaptureByPatterns(urlPatterns),
    executeCloneListing: stubCloneListing,
    executeStockDrawerUpdate: async () => ({ ok: true, skuCode: "S1", targetStock: 1 }),
    executeOnlinePostGroup: async (p) => {
      if (p.input.dryRunReset) {
        return {
          ok: true,
          submitted: false,
          resetDone: true,
          ...makePassSnapshots(["ORD_RESHIP_A"], "圆通快递"),
          capturedTrackingNos: [],
          steps: ["prequote ok"],
        };
      }
      await p.beforeSubmitClick?.();
      return execRes;
    },
    executeAddressModalPrefill: async () => ({ ok: true, readyForSmsInput: false }),
  });

  // Case 1: pre-fetch abort => WAL must be rolled back via onWeaverNotSubmitted (then risk error is thrown).
  const preFetchRpc = processRpcBookingResult(
    ["ORD_L107_A"],
    {},
    { ok: false, captchaDetected: true, reason: "vc_is_render_preflight" },
    undefined,
    "yuantong",
  );
  await assert.rejects(
    () =>
      session.runExclusive("l107_prefetch", async (lockToken) =>
        runDispatchWaveWriter(
          {
            transport: baseTransport({
              ...preFetchRpc,
              ...makePassSnapshots(["ORD_L107_A"]),
            }),
            locators: loadEffectiveLocators(),
            groups: [group],
            liveRefundedOrderIds: [],
            primaryCarrier: "yuantong",
            fallbackCarrier: "yunda",
            maxFreightFen: 1000,
            lockToken,
            onBeforeWeaverSubmit: async (info) => {
              upsertDispatchCheckpoint(walPath, {
                weaverId: info.weaverId,
                weaverNo: info.weaverNo,
                targetOrderIds: info.targetOrderIds,
                status: "submitting",
                updatedAt: Date.now(),
              });
            },
            onWeaverNotSubmitted: async (info) => {
              removeDispatchCheckpoint(walPath, info.weaverId);
            },
          },
          { mode: "full_auto" },
        ),
      ),
    /CAPTCHA_REQUIRED/,
  );
  assert.equal(loadDispatchCheckpoints(walPath).length, 0, "pre-fetch abort must roll back WAL checkpoint");

  // Case 2: post-send timeout => WAL must stay pending (not rolled back).
  await session.runExclusive("l107_timeout", async (lockToken) =>
    runDispatchWaveWriter(
      {
        transport: baseTransport({
          ...timeoutRes,
          ...makePassSnapshots(["ORD_L107_A"]),
        }),
        locators: loadEffectiveLocators(),
        groups: [group],
        liveRefundedOrderIds: [],
        primaryCarrier: "yuantong",
        fallbackCarrier: "yunda",
        maxFreightFen: 1000,
        lockToken,
        onBeforeWeaverSubmit: async (info) => {
          upsertDispatchCheckpoint(walPath, {
            weaverId: info.weaverId,
            weaverNo: info.weaverNo,
            targetOrderIds: info.targetOrderIds,
            status: "submitting",
            updatedAt: Date.now(),
          });
        },
        onWeaverNotSubmitted: async (info) => {
          removeDispatchCheckpoint(walPath, info.weaverId);
        },
      },
      { mode: "full_auto" },
    ),
  );
  assert.equal(loadDispatchCheckpoints(walPath).length, 1, "post-send timeout must preserve WAL checkpoint");
});

test("[L4-04] Track B DOM partial booking puts only explicitly failed IDs in failedOrderIds and keeps uncaptured IDs in WAL", async () => {
  const tmpDir = makeTempDir("wxtz-b1-l404-");
  const counterFile = path.join(tmpDir, "count.txt");
  const snaps = makePassSnapshots(["ORD_A", "ORD_B", "ORD_C"]);
  const fakeBin = makeFakeEgoBin(
    tmpDir,
    `
const fs = require("node:fs");
let s = "";
process.stdin.on("data", (c) => (s += c));
process.stdin.on("end", () => {
  const m = s.match(/fs\\.writeFileSync\\(("[^"]+")/);
  const outFile = m ? JSON.parse(m[1]) : null;
  const countFile = ${JSON.stringify(counterFile)};
  const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) + 1 : 1;
  fs.writeFileSync(countFile, String(n));
  const out = n === 1
    ? {
        ok: true,
        firstSnapshot: ${JSON.stringify(snaps.firstSnapshot)},
        secondSnapshot: ${JSON.stringify(snaps.secondSnapshot)},
        steps: ["dom phase1 ok"],
      }
    : {
        ok: false,
        submitted: true,
        cdpJsonBodies: [
          {
            code: 0,
            data: {
              success_deliver_list: [{ shop_order_id: "ORD_A", tracking_no: "YT10000000001", logistics_company_code: "yuantong" }],
              fail_deliver_list: [{ shop_order_id: "ORD_B", error_msg: "收件地址异常" }],
            },
          },
        ],
        scrapedTrackingNos: [],
        scrapedWaybillRows: [],
        steps: ["dom phase3 partial"],
        error: "本批次部分下单失败：ORD_B 失败",
      };
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(out), "utf8");
});
`,
  );

  const transport = createEgoCliTransport({
    egoBinPath: fakeBin,
    persistentSession: false,
    doudianOrigin: "http://127.0.0.1:3905",
    getCloudEndpointUrl: () => "http://127.0.0.1:3905",
    rateBudget: { maxPer10s: 200, maxPer60s: 600, maxHeavyGoodsPer60s: 200 },
  });

  const session = new BrowserSession();
  const execRes = await session.runExclusive("l404_dom_partial", async (lockToken) =>
    transport.executeOnlinePostGroup({
      input: {
        weaverId: "usr_w1",
        weaverNo: "ZJ26108",
        doudianAddressAlias: "D1-ZJ26108-林姨",
        targetOrderIds: ["ORD_A", "ORD_B", "ORD_C"].map((id) => toOutboundDoudianOrderId(id)),
        primaryCarrier: "yuantong",
        fallbackCarrier: "yunda",
        maxFreightFen: 1000,
        knownRefundedOrderIds: [],
        mode: "full_auto",
        preferDirectRpc: false,
      },
      locators: loadEffectiveLocators().writers.onlinePost,
      lockToken,
    }),
  );

  assert.equal(execRes.submitted, true);
  assert.deepEqual(
    execRes.capturedWaybills?.map((w) => w.externalOrderId),
    ["ORD_A"],
  );
  assert.deepEqual(
    execRes.failedOrderIds,
    ["ORD_B"],
    "only explicitly failed ORD_B may enter failedOrderIds; uncaptured ORD_C must stay out",
  );

  // Verify WAL retains uncaptured ORD_C as pending_waybill_upload when executeDispatchWave runs.
  const walPath = path.join(tmpDir, "dispatch-wal.json");
  const uploadedRows: Array<{ externalOrderId: string; trackingNo: string }> = [];
  const driver = new DoudianEgoCdpDriver({
    browserSession: session,
    transport: {
      capturePassiveJson: async ({ urlPatterns }) =>
        makePassiveCaptureByPatterns(urlPatterns, {
          parcelRows: [{ orderId: "ORD_A", trackingNo: "YT10000000001" }],
        }),
      executeCloneListing: stubCloneListing,
      executeStockDrawerUpdate: async () => ({ ok: true, skuCode: "S1", targetStock: 1 }),
      executeOnlinePostGroup: async (p) => {
        await p.beforeSubmitClick?.();
        return execRes;
      },
      executeAddressModalPrefill: async () => ({ ok: true, readyForSmsInput: false }),
    },
    cloud: makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({ groups: [makeDispatchGroup(["ORD_A", "ORD_B", "ORD_C"])] }),
      "admin.importDouyinLogistics": (payload) => {
        const rows = (payload?.rows as Array<{ externalOrderId: string; trackingNo: string }>) ?? [];
        uploadedRows.push(...rows);
        return { pickupScheduledUpdated: rows.length, notFoundIds: [], casConflictIds: [], casConflictExternalOrderIds: [] };
      },
    }),
    dispatchCheckpointPath: walPath,
    waybillRetryDelaysMs: [0],
  });

  await session.runExclusive("l404_wave", async (lockToken) =>
    driver.executeDispatchWave({ mode: "full_auto", lockToken }),
  );
  const remainingWal = loadDispatchCheckpoints(walPath);
  assert.equal(remainingWal.length, 1, "uncaptured ORD_C must remain in WAL");
  assert.equal(remainingWal[0]?.status, "pending_waybill_upload");
  assert.ok(remainingWal[0]?.targetOrderIds.includes("ORD_C"), "uncaptured ORD_C must stay in pending_waybill_upload WAL");
  assert.ok(!remainingWal[0]?.targetOrderIds.includes("ORD_B"), "explicitly failed ORD_B must be excluded from WAL");
  assert.deepEqual(uploadedRows.map((r) => r.externalOrderId), ["ORD_A"]);
});

test("[L4-01] applyUploadRes, reconcilePendingDispatchWal, and reconcileParcelsAndBills honor casConflictExternalOrderIds and surface parcelCasConflictCount", async () => {
  const tmpDir = makeTempDir("wxtz-b1-l401-");
  const session = new BrowserSession();

  // 1) executeDispatchWave (applyUploadRes): casConflictExternalOrderIds keeps conflicted order in WAL while clearing succeeded order.
  const walWave = path.join(tmpDir, "wal-wave.json");
  const waveDriver = new DoudianEgoCdpDriver({
    browserSession: session,
    transport: {
      capturePassiveJson: async ({ urlPatterns }) => makePassiveCaptureByPatterns(urlPatterns),
      executeCloneListing: stubCloneListing,
      executeStockDrawerUpdate: async () => ({ ok: true, skuCode: "S1", targetStock: 1 }),
      executeOnlinePostGroup: async (p) => {
        await p.beforeSubmitClick?.();
        return {
          ok: true,
          submitted: true,
          ...makePassSnapshots(["ORD_OK", "ORD_CONFLICT"]),
          capturedTrackingNos: ["YT20000000001", "YT20000000002"],
          capturedWaybills: [
            { externalOrderId: "ORD_OK", trackingNo: "YT20000000001", carrierCode: "yuantong" },
            { externalOrderId: "ORD_CONFLICT", trackingNo: "YT20000000002", carrierCode: "yuantong" },
          ],
          steps: ["ok"],
        };
      },
      executeAddressModalPrefill: async () => ({ ok: true, readyForSmsInput: false }),
    },
    cloud: makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({ groups: [makeDispatchGroup(["ORD_OK", "ORD_CONFLICT"])] }),
      "admin.importDouyinLogistics": () => ({
        pickupScheduledUpdated: 1,
        notFoundIds: [],
        casConflictIds: ["pkg_internal_99"],
        casConflictExternalOrderIds: ["ORD_CONFLICT"],
      }),
    }),
    dispatchCheckpointPath: walWave,
    waybillRetryDelaysMs: [0],
  });

  await session.runExclusive("l401_wave", async (lockToken) =>
    waveDriver.executeDispatchWave({ mode: "full_auto", lockToken }),
  );
  const waveWalAfter = loadDispatchCheckpoints(walWave);
  assert.equal(waveWalAfter.length, 1, "CAS conflict on ORD_CONFLICT must keep WAL pending");
  assert.ok(waveWalAfter[0]?.targetOrderIds.includes("ORD_CONFLICT"), "ORD_CONFLICT must remain in pending WAL");

  // 2) reconcilePendingDispatchWal: CAS conflict keeps WAL pending and throws DispatchWalStuckError.
  const walReconcile = path.join(tmpDir, "wal-reconcile.json");
  upsertDispatchCheckpoint(walReconcile, {
    checkpointKey: "dispatch:usr_w1",
    weaverId: "usr_w1",
    weaverNo: "ZJ26108",
    targetOrderIds: ["ORD_CONFLICT"],
    status: "pending_waybill_upload",
    trackingNos: ["YT20000000002"],
    waybills: [{ externalOrderId: "ORD_CONFLICT", trackingNo: "YT20000000002", carrierCode: "yuantong" }],
    updatedAt: Date.now(),
  });
  const reconcileDriver = new DoudianEgoCdpDriver({
    transport: {
      capturePassiveJson: async ({ urlPatterns }) =>
        makePassiveCaptureByPatterns(urlPatterns, {
          parcelRows: [{ orderId: "ORD_CONFLICT", trackingNo: "YT20000000002" }],
        }),
      executeCloneListing: stubCloneListing,
      executeStockDrawerUpdate: async () => ({ ok: true, skuCode: "S1", targetStock: 1 }),
      executeOnlinePostGroup: async () => ({ ok: true, firstSnapshot: makePassSnapshots([]).firstSnapshot, submitted: false, capturedTrackingNos: [], steps: [] }),
      executeAddressModalPrefill: async () => ({ ok: true, readyForSmsInput: false }),
    },
    cloud: makeMockCloud({
      "admin.importDouyinLogistics": () => ({
        pickupScheduledUpdated: 0,
        notFoundIds: [],
        casConflictIds: ["pkg_internal_99"],
        casConflictExternalOrderIds: ["ORD_CONFLICT"],
      }),
    }),
    dispatchCheckpointPath: walReconcile,
  });

  await assert.rejects(
    () => (reconcileDriver as unknown as { reconcilePendingDispatchWal(force: boolean): Promise<void> }).reconcilePendingDispatchWal(false),
    (err) => err instanceof DispatchWalStuckError,
    "reconcilePendingDispatchWal must throw DispatchWalStuckError on casConflictExternalOrderIds",
  );
  assert.equal(loadDispatchCheckpoints(walReconcile).length, 1, "WAL must stay pending after CAS conflict");

  // 3) reconcileParcelsAndBills: keeps WAL pending on casConflictExternalOrderIds and surfaces parcelCasConflictCount.
  const walParcels = path.join(tmpDir, "wal-parcels.json");
  upsertDispatchCheckpoint(walParcels, {
    checkpointKey: "dispatch:usr_w1",
    weaverId: "usr_w1",
    weaverNo: "ZJ26108",
    targetOrderIds: ["ORD_CONFLICT"],
    status: "pending_waybill_upload",
    trackingNos: ["YT20000000002"],
    waybills: [{ externalOrderId: "ORD_CONFLICT", trackingNo: "YT20000000002", carrierCode: "yuantong" }],
    updatedAt: Date.now(),
  });
  const parcelsDriver = new DoudianEgoCdpDriver({
    transport: {
      capturePassiveJson: async ({ urlPatterns }) =>
        makePassiveCaptureByPatterns(urlPatterns, {
          parcelRows: [{ orderId: "ORD_CONFLICT", trackingNo: "YT20000000002" }],
        }),
      executeCloneListing: stubCloneListing,
      executeStockDrawerUpdate: async () => ({ ok: true, skuCode: "S1", targetStock: 1 }),
      executeOnlinePostGroup: async () => ({ ok: true, firstSnapshot: makePassSnapshots([]).firstSnapshot, submitted: false, capturedTrackingNos: [], steps: [] }),
      executeAddressModalPrefill: async () => ({ ok: true, readyForSmsInput: false }),
    },
    cloud: makeMockCloud({
      "admin.importDouyinLogistics": () => ({
        shippedUpdated: 0,
        signedUpdated: 0,
        notFoundIds: [],
        casConflictIds: ["pkg_internal_99"],
        casConflictExternalOrderIds: ["ORD_CONFLICT"],
      }),
    }),
    dispatchCheckpointPath: walParcels,
  });

  const parcelRes = await parcelsDriver.reconcileParcelsAndBills();
  assert.equal(parcelRes.parcelCasConflictCount, 1, "reconcileParcelsAndBills must surface parcelCasConflictCount=1");
  assert.equal(loadDispatchCheckpoints(walParcels).length, 1, "reconcileParcelsAndBills must keep WAL pending on CAS conflict");
});

test("[L2-06] [L4-07] reship WAL persists packageId & failedCarrierCode, replays via admin.recordAutoReship, and leftover reship WAL emits dispatch_wal_stuck", async () => {
  const tmpDir = makeTempDir("wxtz-b1-l206-");
  const walPath = path.join(tmpDir, "reship-wal.json");
  const session = new BrowserSession();

  let failRecordAutoReship = true;
  const cloudCalls: Array<{ action: string; payload: Record<string, unknown> }> = [];
  const transport: EgoBrowserTransport = {
    capturePassiveJson: async ({ urlPatterns }) => makePassiveCaptureByPatterns(urlPatterns),
    queryAftersalesByOrderIds: async () => makePassiveCaptureByPatterns(["after_sale"]),
    executeCloneListing: stubCloneListing,
    executeStockDrawerUpdate: async () => ({ ok: true, skuCode: "S1", targetStock: 1 }),
    executeOnlinePostGroup: async (p) => {
      if (p.input.dryRunReset) {
        return {
          ok: true,
          submitted: false,
          resetDone: true,
          ...makePassSnapshots(["ORD_RESHIP_A"], "中通快递"),
          capturedTrackingNos: [],
          steps: ["prequote ok"],
        };
      }
      await p.beforeSubmitClick?.();
      return {
        ok: true,
        submitted: true,
        ...makePassSnapshots(["ORD_RESHIP_A"], "中通快递"),
        capturedTrackingNos: ["YT88800000001"],
        capturedWaybills: [{ externalOrderId: "ORD_RESHIP_A", trackingNo: "YT88800000001", carrierCode: "zhongtong" }],
        steps: ["rebook ok"],
      };
    },
    cancelOnlinePostPickup: async () => ({
      outcome: "cancelled",
      trackingNo: "YD11100000001",
      detail: "已取消原韵达运单",
    }),
    executeAddressModalPrefill: async () => ({ ok: true, readyForSmsInput: false }),
  };

  const cloud = makeMockCloud(
    {
      "admin.getCopilotStateSnapshot": () => ({
        autoReshipTasks: [
          {
            packageId: "pkg_reship_1",
            externalOrderIds: ["ORD_RESHIP_A"],
            weaverId: "usr_w1",
            weaverNo: "ZJ26108",
            doudianAddressAlias: "D1-ZJ26108-林姨",
            trackingNo: "YD11100000001",
            failedCarrierCode: "yunda",
            excludedCarriers: ["yunda"],
            reason: "超时未揽收自动改派",
          },
        ],
      }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      "admin.recordAutoReship": (payload) => {
        if (failRecordAutoReship) throw new Error("CLOUD_502_TEMP_ERROR");
        return { ok: true, packageId: payload.packageId };
      },
    },
    (action, payload) => { cloudCalls.push({ action, payload }); },
  );

  const driver = new DoudianEgoCdpDriver({
    browserSession: session,
    transport,
    cloud,
    dispatchCheckpointPath: walPath,
    waybillRetryDelaysMs: [0],
  });

  // Step 1: Run executeAutoReshipTasks while admin.recordAutoReship fails transiently.
  const reshipRes = (await session.runExclusive("l206_reship", async (lockToken) =>
    driver.executeAutoReshipTasks({ lockToken }),
  )) as Awaited<ReturnType<DoudianEgoCdpDriver["executeAutoReshipTasks"]>> & {
    outcome?: { status: string };
    pendingWalEntries?: Array<{ checkpointKey?: string }>;
  };

  assert.equal(reshipRes.failed, 1);
  assert.equal(reshipRes.outcome?.status, "unknown", "leftover reship WAL must yield unknown Outcome");
  const savedCps = loadDispatchCheckpoints(walPath) as Array<{
    checkpointKey?: string;
    packageId?: string;
    failedCarrierCode?: string;
    status: string;
  }>;
  assert.equal(savedCps.length, 1);
  assert.equal(savedCps[0]?.checkpointKey, "reship:pkg_reship_1");
  assert.equal(savedCps[0]?.packageId, "pkg_reship_1", "reship WAL must persist packageId");
  assert.equal(savedCps[0]?.failedCarrierCode, "yunda", "reship WAL must persist failedCarrierCode");
  assert.equal(savedCps[0]?.status, "pending_waybill_upload");

  // Step 2: Engine running with a leftover reship WAL checkpoint must emit dispatch_wal_stuck.
  const walPathEngine = path.join(tmpDir, "engine-reship-wal.json");
  upsertDispatchCheckpoint(walPathEngine, {
    checkpointKey: "reship:pkg_reship_stuck",
    weaverId: "usr_w2",
    weaverNo: "ZJ26109",
    targetOrderIds: ["ORD_STUCK_2"],
    status: "pending_waybill_upload",
    trackingNos: ["YT88800000002"],
    waybills: [{ externalOrderId: "ORD_STUCK_2", trackingNo: "YT88800000002", carrierCode: "yuantong" }],
    updatedAt: Date.now(),
    ...({ packageId: "pkg_reship_stuck", failedCarrierCode: "yunda" } as Record<string, unknown>),
  });

  const engineDriver = new DoudianEgoCdpDriver({
    transport,
    cloud: makeMockCloud({
      "admin.getCopilotStateSnapshot": () => ({ autoReshipTasks: [] }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      "admin.recordAutoReship": () => { throw new Error("STILL_STUCK"); },
    }),
    dispatchCheckpointPath: walPathEngine,
  });

  const engine = new WorkstationAutopilotEngine({
    adapter: new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: engineDriver }),
    egoDriver: engineDriver,
    cloud: makeMockCloud({
      "admin.getCopilotStateSnapshot": () => ({ autoReshipTasks: [] }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      "admin.getDoudianSettings": () => ({ settings: {} }),
      "admin.workstationHeartbeat": () => ({ ok: true }),
    }),
    nowFn: () => Date.parse("2026-12-14T03:00:00Z"),
    deferAutostart: true,
    initialConfig: {
      channelDriver: "ego_cdp",
      autopilotMode: "full_auto",
      enableAutoStockCruise: false,
      autoCancelUnpickedRefunds: false,
      cloudEndpointUrl: "http://127.0.0.1:3905/api",
      doudianShopId: "shop_test",
    },
  });

  await engine.runOrdersAndStockCruise({ pullOnly: true });
  const walStuckCards = engine.getSnapshot().exceptions.filter((e) => e.kind === "dispatch_wal_stuck");
  assert.ok(walStuckCards.length >= 1, "leftover reship WAL checkpoint must emit dispatch_wal_stuck exception");
  assert.equal(walStuckCards[0]?.checkpointKey, "reship:pkg_reship_stuck");

  // Step 3: Now recover Step 1's WAL via reconcilePendingDispatchWal — must replay via admin.recordAutoReship (NOT admin.importDouyinLogistics).
  cloudCalls.length = 0;
  failRecordAutoReship = false;
  await (driver as unknown as { reconcilePendingDispatchWal(force: boolean): Promise<void> }).reconcilePendingDispatchWal(false);
  assert.equal(loadDispatchCheckpoints(walPath).length, 0, "reconciled reship WAL must be cleared after admin.recordAutoReship succeeds");
  const reshipReplayCalls = cloudCalls.filter((c) => c.action === "admin.recordAutoReship");
  const logisticsCalls = cloudCalls.filter((c) => c.action === "admin.importDouyinLogistics");
  assert.equal(reshipReplayCalls.length, 1, "reship WAL must replay via admin.recordAutoReship");
  assert.equal(logisticsCalls.length, 0, "reship WAL must NOT be replayed via admin.importDouyinLogistics");
  assert.deepEqual(reshipReplayCalls[0]?.payload, {
    packageId: "pkg_reship_1",
    failedCarrierCode: "yunda",
    newTrackingNo: "YT88800000001",
    newCarrierCode: "zhongtong",
  });
});

test("[L6-12] Direct online-send getPackageConfig guard handles object & stringified JSON and fails closed on non-false auto_combine", async () => {
  const tmpDir = makeTempDir("wxtz-b1-l612-");
  const cfgPayloadFile = path.join(tmpDir, "cfg-payload.json");
  const fakeBin = makeFakeEgoBin(
    tmpDir,
    `
const fs = require("node:fs");
let code = "";
process.stdin.on("data", (c) => (code += c));
process.stdin.on("end", async () => {
  try {
    const cfgBody = JSON.parse(fs.readFileSync(${JSON.stringify(cfgPayloadFile)}, "utf8"));
    const mockFetch = async (urlStr) => {
      const u = new URL(urlStr, "http://127.0.0.1:3905");
      const jsonRes = (body) => ({
        ok: true, status: 200, url: u.href, redirected: false,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => JSON.stringify(body),
        json: async () => body,
      });
      if (u.pathname === "/api/order/getPackageConfig") return jsonRes(cfgBody);
      if (u.pathname === "/api/order/searchlist") {
        return jsonRes({
          code: 0,
          data: [{
            shop_order_id: "6948100000000000001",
            order_status: 2,
            receiver_info: { post_receiver: "A*", post_tel: "138****0000", post_addr: { province: "浙江省", city: "杭州市" } },
            product_item: [{ item_order_id: "6948100000000000001" }],
          }],
          total: 1,
        });
      }
      if (u.pathname === "/shopuser/tshopuser/getAfterSaleList") {
        return jsonRes({
          code: 0,
          data: {
            normal_address_count: 1,
            abnormal_address_count: 0,
            address_list: [{ address_id: "1", user_name: "D1-ZJ26108-林姨", mobile: "13800000001" }],
          },
        });
      }
      if (u.pathname === "/api/order/get_online_send_express") {
        return jsonRes({
          code: 0,
          data: {
            express_list: [{ company_code: "yuantong", company_name: "圆通快递", estimate_freight: 420 }],
          },
        });
      }
      return jsonRes({ code: 0, data: {} });
    };
    globalThis.location = { href: "http://127.0.0.1:3905/ffa/morder/logistics/online-post", origin: "http://127.0.0.1:3905" };
    globalThis.window = { __vc_is_render__: false, setInterval, clearInterval, setTimeout, clearTimeout, fetch: mockFetch };
    globalThis.document = { querySelectorAll: () => [], querySelector: () => null, body: { innerText: "" } };
    globalThis.fetch = mockFetch;
    const page = {
      label: "p1",
      goto: async () => {},
      cdp: async () => ({}),
      events: async () => [],
      evaluate: async (fn, arg) => fn(arg),
    };
    const space = { name: "wxtz-doudian-workstation", id: "sp1", pages: async () => [page], adopt: async () => page, finish: async () => {} };
    const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
    await new AsyncFn("page", "sleep", "listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace", code)(
      page, async () => {}, async () => [space], async () => space, async () => space, async () => space,
    );
  } catch (e) {
    process.stderr.write(String(e && e.stack || e) + "\\n");
    process.exit(1);
  }
});
`,
  );

  const transport = createEgoCliTransport({
    egoBinPath: fakeBin,
    persistentSession: false,
    doudianOrigin: "http://127.0.0.1:3905",
    getCloudEndpointUrl: () => "http://127.0.0.1:3905",
    rateBudget: { maxPer10s: 200, maxPer60s: 600, maxHeavyGoodsPer60s: 200 },
  });

  const session = new BrowserSession();
  const runCase = async (cfgBody: unknown) => {
    fs.writeFileSync(cfgPayloadFile, JSON.stringify(cfgBody));
    return session.runExclusive("l612_case", async (lockToken) =>
      transport.executeOnlinePostGroup({
        input: {
          weaverId: "usr_w1",
          weaverNo: "ZJ26108",
          doudianAddressAlias: "D1-ZJ26108-林姨",
          targetOrderIds: [toOutboundDoudianOrderId("6948100000000000001")],
          primaryCarrier: "yuantong",
          fallbackCarrier: "yunda",
          maxFreightFen: 1000,
          knownRefundedOrderIds: [],
          mode: "confirm_once",
          preferDirectRpc: true,
        },
        locators: loadEffectiveLocators().writers.onlinePost,
        lockToken,
      }),
    );
  };

  const blockedCases: Array<{ label: string; body: unknown }> = [
    { label: "object auto_combine=true", body: { code: 0, data: { package_config: { config_value: { auto_combine: true } } } } },
    { label: "stringified auto_combine=true", body: { code: 0, data: { package_config: { config_value: '{"auto_combine":true}' } } } },
    { label: "malformed JSON config_value", body: { code: 0, data: { package_config: { config_value: "{invalid-json" } } } },
    { label: "empty object missing auto_combine", body: { code: 0, data: { package_config: { config_value: "{}" } } } },
    { label: "non-boolean auto_combine string", body: { code: 0, data: { package_config: { config_value: '{"auto_combine":"false"}' } } } },
    { label: "missing config_value", body: { code: 0, data: {} } },
  ];

  for (const c of blockedCases) {
    const res = await runCase(c.body);
    assert.ok(
      (res.firstSnapshot?.blockingAlerts ?? []).some((a) => /auto_combine|getPackageConfig/i.test(a)),
      `expected getPackageConfig/auto_combine blocking alert for ${c.label}, got ${JSON.stringify(res.firstSnapshot?.blockingAlerts)} (error=${res.error})`,
    );
  }

  const allowedCases: Array<{ label: string; body: unknown }> = [
    { label: "object auto_combine=false", body: { code: 0, data: { package_config: { config_value: { auto_combine: false } } } } },
    { label: "stringified auto_combine=false", body: { code: 0, data: { package_config: { config_value: '{"auto_combine":false}' } } } },
  ];

  for (const c of allowedCases) {
    const res = await runCase(c.body);
    assert.equal(
      (res.firstSnapshot?.blockingAlerts ?? []).some((a) => /auto_combine|getPackageConfig/i.test(a)),
      false,
      `did not expect getPackageConfig alert for ${c.label}, got ${JSON.stringify(res.firstSnapshot?.blockingAlerts)}`,
    );
  }
});

test("[B1-Outcome-BrowserLock] External writes return shared Outcome<T> and enforce active BrowserLockToken", async () => {
  const tmpDir = makeTempDir("wxtz-b1-lock-");
  const fakeBin = makeFakeEgoBin(
    tmpDir,
    `
const fs = require("node:fs");
let s = "";
process.stdin.on("data", (c) => (s += c));
process.stdin.on("end", () => {
  const m = s.match(/fs\\.writeFileSync\\(("[^"]+")/);
  const outFile = m ? JSON.parse(m[1]) : null;
  if (!outFile) return;
  if (s.includes("rpcCancel")) {
    fs.writeFileSync(outFile, JSON.stringify({ outcome: "cancelled", trackingNo: "YT12345678901", detail: "ok" }), "utf8");
    return;
  }
  if (s.includes("/product/tproduct/previewOnline")) {
    fs.writeFileSync(outFile, JSON.stringify({
      ok: true,
      body: { code: 0, data: { spec_prices: [{ sku_id: "s1", code: "SKU-1", stock_num: 5 }] } },
    }), "utf8");
    return;
  }
  if (s.includes("stock_incr_num")) {
    fs.writeFileSync(outFile, JSON.stringify({}), "utf8");
    return;
  }
  fs.writeFileSync(outFile, JSON.stringify({ ok: true, skuCode: "SKU-1", targetStock: 5, readbackStock: 5 }), "utf8");
});
`,
  );
  const transport = createEgoCliTransport({
    egoBinPath: fakeBin,
    persistentSession: false,
    doudianOrigin: "http://127.0.0.1:3905",
    getCloudEndpointUrl: () => "http://127.0.0.1:3905",
    rateBudget: { maxPer10s: 200, maxPer60s: 600, maxHeavyGoodsPer60s: 200 },
  });

  // 1) Forged / expired BrowserLockToken must be rejected at runtime by all browser-write methods.
  const session = new BrowserSession();
  let expiredToken!: BrowserLockToken;
  await session.runExclusive("expire_me", async (t) => {
    expiredToken = t;
  });
  const forgedToken = { opName: "forged", acquiredAt: Date.now() } as BrowserLockToken;

  await assert.rejects(
    () =>
      transport.executeDirectStockUpdate!({
        productId: "p1",
        skuId: "s1",
        skuCode: "SKU-1",
        specDetailIds: "",
        stepStockNum: 1,
        currentStock: 1,
        targetStock: 5,
        reqToken: "",
        lockToken: expiredToken,
      }),
    /BROWSER_LOCK_REQUIRED/,
    "executeDirectStockUpdate must reject expired BrowserLockToken",
  );
  await assert.rejects(
    () =>
      transport.executeStockDrawerUpdate({
        skuCode: "SKU-1",
        targetStock: 5,
        locators: loadEffectiveLocators().writers.stockDrawer,
        lockToken: forgedToken,
      }),
    /BROWSER_LOCK_REQUIRED/,
    "executeStockDrawerUpdate must reject forged BrowserLockToken",
  );
  await assert.rejects(
    () =>
      transport.executeOnlinePostGroup({
        input: {
          weaverId: "usr_w1",
          weaverNo: "ZJ26108",
          doudianAddressAlias: "D1-ZJ26108-林姨",
          targetOrderIds: [toOutboundDoudianOrderId("ORD_LOCK_A")],
          primaryCarrier: "yuantong",
          fallbackCarrier: "yunda",
          maxFreightFen: 1000,
          knownRefundedOrderIds: [],
          mode: "assist_fill",
        },
        locators: loadEffectiveLocators().writers.onlinePost,
        lockToken: forgedToken,
      }),
    /BROWSER_LOCK_REQUIRED/,
    "executeOnlinePostGroup must reject forged BrowserLockToken",
  );
  const driver = new DoudianEgoCdpDriver({ transport, browserSession: session });
  await assert.rejects(
    () =>
      driver.cancelScheduledPickup({
        externalOrderId: toOutboundDoudianOrderId("ORD_LOCK_A"),
        trackingNo: "YT12345678901",
        lockToken: expiredToken,
      }),
    /BROWSER_LOCK_REQUIRED/,
    "cancelScheduledPickup must reject expired BrowserLockToken",
  );

  // 2) Active BrowserLockToken succeeds and external writes return shared Outcome<T>.
  await session.runExclusive("valid_writes", async (lockToken) => {
    const stockDirect = (await transport.executeDirectStockUpdate!({
      productId: "p1",
      skuId: "s1",
      skuCode: "SKU-1",
      specDetailIds: "",
      stepStockNum: 1,
      currentStock: 1,
      targetStock: 5,
      reqToken: "",
      lockToken,
    })) as Awaited<ReturnType<NonNullable<EgoBrowserTransport["executeDirectStockUpdate"]>>> & {
      outcome?: { status: string };
    };
    assert.equal(stockDirect.outcome?.status, "ok", "executeDirectStockUpdate must return Outcome ok");

    const stockDrawer = (await transport.executeStockDrawerUpdate({
      productId: "p1",
      skuCode: "SKU-1",
      targetStock: 5,
      locators: loadEffectiveLocators().writers.stockDrawer,
      lockToken,
    })) as Awaited<ReturnType<EgoBrowserTransport["executeStockDrawerUpdate"]>> & { outcome?: { status: string } };
    assert.equal(stockDrawer.outcome?.status, "ok", "executeStockDrawerUpdate must return Outcome ok");

    const cancelRes = (await driver.cancelScheduledPickup({
      externalOrderId: toOutboundDoudianOrderId("ORD_LOCK_A"),
      trackingNo: "YT12345678901",
      lockToken,
    })) as Awaited<ReturnType<DoudianEgoCdpDriver["cancelScheduledPickup"]>> & {
      writeOutcome?: { status: string };
    };
    assert.equal(
      cancelRes.writeOutcome?.status,
      "ok",
      `cancelScheduledPickup must return writeOutcome ok (got ${JSON.stringify(cancelRes)})`,
    );
  });
});

test("[D3A-03] bookingOutcome rejects malformed Outcome payloads and maps dispatch failures to failedOutcome", () => {
  const malformed: Array<{ label: string; value: unknown }> = [
    { label: "bare ok", value: { status: "ok" } },
    { label: "bare unknown", value: { status: "unknown" } },
    { label: "ok wrong value object", value: { status: "ok", value: {} } },
    { label: "unknown without reconcileRequired", value: { status: "unknown", reason: "timeout" } },
    { label: "failed without retryable", value: { status: "failed", reason: "err" } },
    { label: "failed blank reason", value: { status: "failed", retryable: false, reason: "  " } },
  ];

  const badDispatchArg = (value: unknown) =>
    ({ ok: false, submitted: false, capturedTrackingNos: [], outcome: value }) as Parameters<typeof toDispatchExecutionOutcome>[0];
  for (const c of malformed) {
    assert.deepEqual(
      toDispatchExecutionOutcome(badDispatchArg(c.value)),
      failedOutcome("发件执行未通过", { retryable: false }),
      `toDispatchExecutionOutcome must reject ${c.label}`,
    );
  }
  const validDispatch = okOutcome({
    submitted: true,
    capturedTrackingNos: ["YT1"],
    capturedWaybills: [{ externalOrderId: "O1", trackingNo: "YT1", carrierCode: "yuantong" }],
  });
  assert.equal(toDispatchExecutionOutcome(badDispatchArg(validDispatch)), validDispatch);
  const validDispatchUnknown = unknownOutcome("timeout");
  assert.equal(toDispatchExecutionOutcome(badDispatchArg(validDispatchUnknown)), validDispatchUnknown);

  const badStockArg = (value: unknown) =>
    ({ ok: false, skuCode: "SKU-1", error: "权限被拒绝", outcome: value }) as Parameters<typeof toStockWriteOutcome>[0];
  for (const c of malformed) {
    assert.deepEqual(
      toStockWriteOutcome(badStockArg(c.value), 5),
      failedOutcome("权限被拒绝", { retryable: false }),
      `toStockWriteOutcome must reject ${c.label}`,
    );
  }
  assert.deepEqual(
    toStockWriteOutcome(badStockArg({ status: "ok", value: { skuCode: "SKU-1", readbackStock: Number.NaN } }), 5),
    failedOutcome("权限被拒绝", { retryable: false }),
  );
  const validStock = okOutcome({ skuCode: "SKU-1", readbackStock: 5 });
  assert.equal(toStockWriteOutcome(badStockArg(validStock), 5), validStock);

  const badCancelArg = (value: unknown) =>
    ({ outcome: "cancel_failed", detail: "按钮不可用", writeOutcome: value }) as Parameters<typeof toCancelPickupOutcome>[0];
  for (const c of malformed) {
    assert.deepEqual(
      toCancelPickupOutcome(badCancelArg(c.value)),
      failedOutcome("按钮不可用", { retryable: false }),
      `toCancelPickupOutcome must reject ${c.label}`,
    );
  }
  const validCancel = okOutcome({ status: "cancelled" as const, trackingNo: "YT1", detail: "ok" });
  assert.equal(toCancelPickupOutcome(badCancelArg(validCancel)), validCancel);
});

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DEFAULT_STAGING_API_URL, toOutboundDoudianOrderId, type DoudianDispatchGroupItem, type DoudianOutboundOrderId } from "@wxtz/shared";
import { persistLocatorOverride } from "../ariaHealer.ts";
import { scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import {
  buildParentOrderIdByTarget,
  commitDouyinBatchToCloud,
  evaluateDispatchSnapshots,
} from "../domainHelpers.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { decodeStructuredEgoParamsFromScript } from "../ego/egoScriptRunner.ts";
import { buildExportTriggerScriptSnippet } from "../ego/exportCenterDriver.ts";
import { DOM_HELPERS_JS, DOUDIAN_DIRECT_REQUEST_JS } from "../ego/inPageSnippets.ts";
import { resolveEffectiveWriteStage } from "../ego/riskForensics.ts";
import {
  createEgoCliTransport,
  extractCaptureItemTimeBounds,
  extractDomWaybillsFromCdpAndRows,
  isBrowserNetworkHangError,
  processRpcBookingResult,
} from "../egoDriver.ts";
import {
  parseDoudianAftersaleListJson,
  parseDoudianOrderSearchListJson,
} from "../jsonParsers.ts";
import { loadDispatchCheckpoints, saveDispatchCheckpoints } from "../stateStore.ts";
import { runDispatchWaveWriter } from "../writers/dispatchWriter.ts";
import { runStockDrawerSyncWriter } from "../writers/stockDrawerWriter.ts";
import {
  createFakeEgoBin,
  makeCapture,
  makeCaptureByRoute,
  makeDispatchGroup,
  makeGoodSnap,
  makeMockCloud,
  makeOkCap,
  makeParcelJson,
  makeSubmitRes,
  makeTransport,
  withTempDir,
  withTestBrowserLock,
} from "./_helpers.ts";

const PROD_DB = "https://wxtz-prod-001.ap-shanghai.app.tcloudbase.com/wxtz-api";
const STAGING_DB = DEFAULT_STAGING_API_URL;
const LIVE_DOUDIAN = "https://fxg.jinritemai.com";

// ---------------------------------------------------------------------------
// M1-02: exportCenterDriver honors RESUME_TASK_ID in parcels & shipping_bills
// ---------------------------------------------------------------------------
test("[M1-02] exportCenterDriver honors RESUME_TASK_ID in parcels & shipping_bills and fails closed after 2 misses", async () => {
  const runSnippet = async (
    snippet: string,
    fetchHandler: (url: string) => { status?: number; body?: unknown; headers?: Record<string, string> },
  ) => {
    const calledUrls: string[] = [];
    const fakeWindow = {
      __vc_is_render__: false,
      setInterval,
      clearInterval,
      setTimeout: (fn: () => void) => setTimeout(fn, 1),
      clearTimeout,
      fetch: async (url: string) => {
        calledUrls.push(String(url));
        const res = fetchHandler(String(url));
        const bodyObj = res.body ?? { code: 0, data: [] };
        const jsonText = JSON.stringify(bodyObj);
        return {
          status: res.status ?? 200,
          redirected: false,
          url: String(url),
          headers: { get: (k: string) => (res.headers ?? { "content-type": "application/json" })[k.toLowerCase()] ?? null },
          text: async () => jsonText,
          json: async () => bodyObj,
          arrayBuffer: async () => new TextEncoder().encode(jsonText).buffer,
        };
      },
    };
    const fakeDocument = { querySelectorAll: () => [], body: { innerText: "" } };
    const fakeLocation = { href: "https://fxg.jinritemai.com/ffa/morder/order/export", origin: "https://fxg.jinritemai.com" };
    const fakeStorage = { getItem: () => null };
    const fastSetTimeout = (fn: () => void) => setTimeout(fn, 1);
    const fn = new Function(
      "window",
      "document",
      "location",
      "localStorage",
      "setTimeout",
      "AbortController",
      "btoa",
      "TextDecoder",
      `return ${snippet};`,
    );
    const result = await fn(
      fakeWindow,
      fakeDocument,
      fakeLocation,
      fakeStorage,
      fastSetTimeout,
      AbortController,
      (s: string) => Buffer.from(s, "binary").toString("base64"),
      TextDecoder,
    );
    return { result, calledUrls };
  };

  // Parcels resume: skips exportPackageList creation, does NOT fall back to arr[0] (other task), fails closed after 2 misses
  const parcelSnippet = buildExportTriggerScriptSnippet({
    reportKind: "parcels",
    startSec: 1_760_000_000,
    endSec: 1_760_100_000,
    saveDir: "/tmp",
    resumeTaskId: "parcel_target_999",
  });
  const pOut = await runSnippet(parcelSnippet, (url) => {
    if (url.includes("queryExceptionExportStatus")) {
      return { body: { code: 0, data: [{ task_id: "other_unrelated_111", status: "SUCCESS" }] } };
    }
    return { body: { code: 0, data: {} } };
  });
  assert.equal(pOut.result.ok, false);
  assert.equal(pOut.result.status, "failed");
  assert.match(String(pOut.result.reason), /parcel_target_999/);
  assert.equal(pOut.calledUrls.some((u) => u.includes("exportPackageList")), false, "must NOT create a new parcel export when resumeTaskId is set");
  assert.equal(pOut.calledUrls.filter((u) => u.includes("queryExceptionExportStatus")).length, 2, "must fail closed after 2 misses");

  // Shipping bills resume: skips ExportSettlementList, does NOT fall back to list[0], fails closed after 2 misses
  const billSnippet = buildExportTriggerScriptSnippet({
    reportKind: "shipping_bills",
    startSec: 1_760_000_000,
    endSec: 1_760_100_000,
    saveDir: "/tmp",
    resumeTaskId: "bill_target_888",
  });
  const bOut = await runSnippet(billSnippet, (url) => {
    if (url.includes("ListExportSettlementTask")) {
      return { body: { code: 0, data: { list: [{ taskId: "other_bill_222", status: 60, downloadUrl: "https://fxg.jinritemai.com/fake.xlsx" }] } } };
    }
    return { body: { code: 0, data: {} } };
  });
  assert.equal(bOut.result.ok, false);
  assert.equal(bOut.result.status, "failed");
  assert.match(String(bOut.result.reason), /bill_target_888/);
  assert.equal(bOut.calledUrls.some((u) => u.includes("ExportSettlementList")), false, "must NOT create a new bill export when resumeTaskId is set");
  assert.equal(bOut.calledUrls.filter((u) => u.includes("ListExportSettlementTask")).length, 2, "must fail closed after 2 misses");
});

// ---------------------------------------------------------------------------
// M1-06 & M1-11: transfer_receiver_info, extractDoudianOrderTags, saleMode
// ---------------------------------------------------------------------------
test("[M1-06][M1-11] parseDoudianOrderSearchListJson injects 已改地址 for order/receiver transfer_receiver_info, normalizes risk tags, and extracts saleMode", () => {
  const res = parseDoudianOrderSearchListJson({
    data: {
      list: [
        {
          shop_order_id: "6951000000000000001",
          order_status: 2,
          pay_amount: 5800,
          presell_type: 1,
          shop_order_tag: [{ text: "延迟发货审核" }],
          receiver_info: {
            post_receiver: "王*",
            post_tel: "138****0001",
            post_addr: { province: "浙江省", city: "杭州市" },
            transfer_receiver_info: { post_addr: { province: "广东省", city: "深圳市" } },
          },
          product_item: [{ item_order_id: "6951000000000000101", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }],
        },
        {
          shop_order_id: "6951000000000000002",
          order_status: 2,
          pay_amount: 5800,
          presell_type: 0,
          transfer_receiver_info: { province: "江苏省", city: "苏州市" },
          order_tag_list: [{ text: "修改地址申请" }],
          receiver_info: { post_receiver: "李*", post_tel: "139****0002", post_addr: { province: "浙江省", city: "宁波市" } },
          product_item: [{ item_order_id: "6951000000000000102", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }],
        },
        {
          shop_order_id: "6951000000000000003",
          order_status: 2,
          pay_amount: 5800,
          delivery_type_desc: "现货48小时发",
          receiver_info: { post_receiver: "赵*", post_tel: "137****0003", post_addr: { province: "浙江省", city: "嘉兴市" } },
          product_item: [{ item_order_id: "6951000000000000103", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }],
        },
      ],
    },
  });
  assert.equal(res.rows.length, 3);
  const r1 = res.rows[0]!;
  assert.equal(r1.province, "广东省");
  assert.equal(r1.city, "深圳市");
  assert.ok(r1.doudianRiskTags?.includes("已改地址"), "receiver.transfer_receiver_info must inject 已改地址");
  assert.ok(r1.doudianRiskTags?.includes("平台风控/拦截"), "orderRiskTags must normalize through extractDoudianOrderTags");
  assert.equal(r1.saleMode, "presale");

  const r2 = res.rows[1]!;
  assert.ok(r2.doudianRiskTags?.includes("已改地址"), "order.transfer_receiver_info must inject 已改地址");
  assert.equal(r2.saleMode, "spot");

  const r3 = res.rows[2]!;
  assert.equal(r3.saleMode, "spot");
  assert.equal(r3.doudianRiskTags?.includes("已改地址") ?? false, false);
});

// ---------------------------------------------------------------------------
// M1-08 & M1-09: csvHotFolder directional pair-age & FATAL_WARN_RE
// ---------------------------------------------------------------------------
test("[M1-08][M1-09] csvHotFolder allows aftersale CSV exported hours AFTER order CSV, rejects stale aftersale, and treats 时间格式非法/运单号为空 as fatal", async () => {
  await withTempDir("wxtz-r3-csv-", async (dir) => {
    const ordersCsv = "主订单编号,子订单编号,商家编码,选购商品,商品数量,订单应付金额,省,市,收件人,手机号\n6952000000000000001,6952000000000000001,TZ-SASA-01,萨萨,1,58.00,浙江省,杭州市,王*,138****0001\n";
    const refundsCsv = "订单号,售后状态,售后原因\n6952000000000000009,售后关闭,不想要\n";
    const orderFile = path.join(dir, "orders.csv");
    const refundFile = path.join(dir, "aftersales.csv");
    fs.writeFileSync(orderFile, ordersCsv, "utf8");
    fs.writeFileSync(refundFile, refundsCsv, "utf8");

    const baseSec = Math.floor(Date.now() / 1000) - 10_000;
    // Aftersale exported 2 hours AFTER order CSV (> 30min maxPairAgeDiffMs, <= 24h) -> must pair!
    fs.utimesSync(orderFile, baseSec, baseSec);
    fs.utimesSync(refundFile, baseSec + 7200, baseSec + 7200);
    const cloud = makeMockCloud({ "admin.commitDouyinCsv": () => ({ createdPackages: 1, mergedOrders: 0, cancelledPreMake: 0 }) });
    const resNewer = await scanAndIngestCsvHotFolder({ hotFolderDir: dir, cloud, archiveProcessed: false });
    assert.equal(resNewer.deferredUnpairedOrders.length, 0);
    assert.equal(resNewer.committedOrders, 1);

    // Aftersale exported 2 hours BEFORE order CSV (> 30min stale) -> must defer!
    fs.utimesSync(orderFile, baseSec + 7200, baseSec + 7200);
    fs.utimesSync(refundFile, baseSec, baseSec);
    const resOlder = await scanAndIngestCsvHotFolder({ hotFolderDir: dir, cloud, archiveProcessed: false });
    assert.equal(resOlder.deferredUnpairedOrders.length, 1);
    assert.equal(resOlder.committedOrders, 0);

    // M1-09: logistics CSV with empty trackingNo -> triggers 运单号为空 fatal warning -> rejected
    const badLogFile = path.join(dir, "bad_logistics.csv");
    fs.writeFileSync(badLogFile, "订单编号,运单号,快递公司,揽收时间\n6952000000000000001,,韵达快递,2026-12-01 10:00:00\n", "utf8");
    const badTimeFile = path.join(dir, "bad_time_logistics.csv");
    fs.writeFileSync(badTimeFile, "订单编号,运单号,快递公司,揽收时间\n6952000000000000001,YD999000111222,韵达快递,NOT_A_VALID_DATE\n", "utf8");
    const resFatal = await scanAndIngestCsvHotFolder({ hotFolderDir: dir, cloud, archiveProcessed: false });
    assert.ok(resFatal.errors.some((e) => e.includes("bad_logistics.csv") && /运单号为空/.test(e)), `expected 运单号为空 fatal error, got: ${resFatal.errors.join("; ")}`);
    assert.ok(resFatal.errors.some((e) => e.includes("bad_time_logistics.csv") && /时间格式非法/.test(e)), `expected 时间格式非法 fatal error, got: ${resFatal.errors.join("; ")}`);
    assert.equal(resFatal.committedLogistics, 0);
  });
});

// ---------------------------------------------------------------------------
// M1-10: pullOrdersAndAftersales checks parentExternalOrderId for highRiskMakingRefunds
// ---------------------------------------------------------------------------
test("[M1-10] pullOrdersAndAftersales includes parentExternalOrderId in highRiskMakingRefunds lookup", async () => {
  const lookupBatches: string[][] = [];
  const cloud = makeMockCloud({
    "admin.batchLookupOrderFulfillmentCards": (p) => {
      const ids = p.externalOrderIds as string[];
      lookupBatches.push(ids);
      return {
        cards: {
          "6953000000000000101": { found: false, externalOrderId: "6953000000000000101" },
          "6953000000000000001": { found: true, externalOrderId: "6953000000000000001", isMakingOrPast: true, packageId: "pkg_mk_1", packageStatus: "making" },
        },
      };
    },
    "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 }),
  });
  const transport = makeTransport({
    capturePassiveJson: makeCaptureByRoute({
      orders: { code: 0, data: [] },
      aftersales: {
        data: {
          total: 1,
          items: [
            {
              after_sale_info: { after_sale_status: 6, after_sale_status_desc: "待商家审核" },
              order_info: { shop_order_id: "6953000000000000001", sku_order_id: "6953000000000000101" },
            },
          ],
        },
      },
    }),
  });
  const driver = new DoudianEgoCdpDriver({ transport, cloud });
  const pull = await driver.pullOrdersAndAftersales({ forceFull: true });
  assert.ok(lookupBatches.flat().includes("6953000000000000001"), "lookup must include parentExternalOrderId");
  assert.deepEqual(pull.highRiskMakingRefunds, ["6953000000000000101"]);
  assert.equal(pull.highRiskMakingRefundCards?.["6953000000000000101"]?.packageId, "pkg_mk_1");
});

// ---------------------------------------------------------------------------
// M2-02: prepareWeaverAddressSync & probeSessionAndAddressBook validate getAfterSaleList
// ---------------------------------------------------------------------------
test("[M2-02] prepareWeaverAddressSync & probeSessionAndAddressBook validate /shopuser/tshopuser/getAfterSaleList via assertMatchedJson", async () => {
  // Response only has shopAddressPreCheck (missing getAfterSaleList) -> must throw
  const missingListTransport = makeTransport({
    capturePassiveJson: async (p) =>
      makeCapture(p.pageUrl, [{ url: "https://fxg.jinritemai.com/shopuser/tshopuser/shopAddressPreCheck", status: 200, body: { code: 0, data: {} } }]),
  });
  const driverMissing = new DoudianEgoCdpDriver({ transport: missingListTransport });
  await assert.rejects(() => driverMissing.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "ZJ26108", inFlightPackageCount: 0 }), /地址/);
  await assert.rejects(() => driverMissing.probeSessionAndAddressBook(), /地址/);

  // Response has getAfterSaleList with biz error code != 0 -> must throw
  const bizErrTransport = makeTransport({
    capturePassiveJson: async (p) =>
      makeCapture(p.pageUrl, [{ url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList", status: 200, body: { code: 50001, msg: "地址服务繁忙" } }]),
  });
  const driverErr = new DoudianEgoCdpDriver({ transport: bizErrTransport });
  await assert.rejects(() => driverErr.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "ZJ26108", inFlightPackageCount: 0 }), /地址服务繁忙/);
  await assert.rejects(() => driverErr.probeSessionAndAddressBook(), /地址服务繁忙/);
});

// ---------------------------------------------------------------------------
// M2-04: executeDispatchWave passes onlyEligibleNow: !opts.singleWeaverId && !opts.urgentOnly
// ---------------------------------------------------------------------------
test("[M2-04] executeDispatchWave passes onlyEligibleNow=false for urgentOnly or singleWeaverId and true for normal waves", async () => {
  const observedFlags: boolean[] = [];
  const cloud = makeMockCloud({
    "admin.listDoudianDispatchQueue": (p) => {
      observedFlags.push(Boolean(p.onlyEligibleNow));
      return { groups: [] };
    },
  });
  const transport = makeTransport({
    queryAftersalesByOrderIds: async () => makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", { data: { total: 0, items: [] } }),
  });
  const driver = new DoudianEgoCdpDriver({ transport, cloud });
  await driver.executeDispatchWave({});
  await driver.executeDispatchWave({ urgentOnly: true });
  await driver.executeDispatchWave({ singleWeaverId: "usr_w1" });
  assert.deepEqual(observedFlags, [true, false, false]);
});

// ---------------------------------------------------------------------------
// M4-01, M4-04, M4-05: carrierCode, sub.logistics_code, synthetic siblings, parentOrderIdByTarget, WAL, full_auto fail-closed
// ---------------------------------------------------------------------------
test("[M4-01] processRpcBookingResult preserves carrierCode, supports sub.logistics_code, and maps all synthetic siblings", () => {
  const parent = "6954000000000000001";
  const syn1 = `${parent}_1`;
  const syn2 = `${parent}_2`;
  const r1 = processRpcBookingResult(
    [syn1, syn2],
    undefined,
    {
      ok: true,
      body: {
        code: 0,
        data: {
          success_deliver_list: [
            { shop_order_id: parent, logistics_code: "YT777888999000", logistics_company_code: "yuantong" },
          ],
        },
      },
    },
    undefined,
    "yunda",
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.capturedWaybills.length, 2);
  assert.deepEqual(
    r1.capturedWaybills.sort((a, b) => a.externalOrderId.localeCompare(b.externalOrderId)),
    [
      { externalOrderId: syn1, trackingNo: "YT777888999000", carrierCode: "yuantong" },
      { externalOrderId: syn2, trackingNo: "YT777888999000", carrierCode: "yuantong" },
    ],
  );

  // Nested sub.logistics_code + fallbackCarrierCode
  const r2 = processRpcBookingResult(
    ["6954000000000000002"],
    undefined,
    {
      ok: true,
      body: {
        code: 0,
        data: {
          success_fetch_tracking_no_list: [
            { shop_order_list: [{ shop_order_id: "6954000000000000002", logistics_code: "ZT123456789012" }] },
          ],
        },
      },
    },
    undefined,
    "中通快递",
  );
  assert.deepEqual(r2.capturedWaybills, [
    { externalOrderId: "6954000000000000002", trackingNo: "ZT123456789012", carrierCode: "zhongtong" },
  ]);
});

test("[M4-01][M4-04][M4-05] buildParentOrderIdByTarget, evaluateDispatchSnapshots, dryRun, WAL recovery & backfill preserve carrierCode and parentOrderIdByTarget", async () => {
  const childId = "6955000000000000101";
  const parentId = "6955000000000000001";
  const group: DoudianDispatchGroupItem = makeDispatchGroup({
    weaverId: "usr_w1",
    weaverNo: "ZJ26108",
    orderIds: [childId],
    packages: [{
      packageId: "pkg_child_1",
      externalOrderIds: [childId],
      parentExternalOrderIds: [parentId],
      skuSummary: "TZ-SASA-01 × 1",
      buyerCity: "杭州市",
    }],
  });
  assert.deepEqual(buildParentOrderIdByTarget(group), { [childId]: parentId });

  // evaluateDispatchSnapshots blocks when parentId is refunded (Gate 5 via parentOrderIdByTarget)
  const snap = makeGoodSnap([childId], "ZJ26108", "韵达快递");
  const ev = evaluateDispatchSnapshots({
    targetOrderIds: [childId],
    group,
    primaryCarrier: "韵达快递",
    fallbackCarrier: "中通快递",
    maxFreightFen: 600,
    liveRefundedOrderIds: [parentId],
    firstSnapshot: snap,
    secondSnapshot: snap,
  });
  assert.equal(ev.gate1.allGreen, false);
  assert.ok(ev.gate1.refundedOrderIds.includes(childId));

  // dryRunOnlinePostSingleOrder threads parentOrderIdByTarget to transport and evaluateDispatchSnapshots
  let dryInputParentMap: Record<string, string> | undefined;
  const dryTransport = makeTransport({
    executeOnlinePostGroup: async ({ input }) => {
      dryInputParentMap = input.parentOrderIdByTarget;
      return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, resetDone: true, capturedTrackingNos: [] };
    },
  });
  const dryDriver = new DoudianEgoCdpDriver({ transport: dryTransport });
  const dryRes = await dryDriver.dryRunOnlinePostSingleOrder({ group, orderId: childId, liveRefundedOrderIds: [parentId] });
  assert.deepEqual(dryInputParentMap, { [childId]: parentId });
  assert.equal(dryRes.allGatesGreen, false);

  // WAL recovery preserves carrierCode on saved waybills AND matches unresolved childId via cp.parentOrderIdByTarget
  await withTempDir("wxtz-r3-wal-", async (dir) => {
    const walPath = path.join(dir, "wal.json");
    saveDispatchCheckpoints(walPath, [
      {
        weaverId: "usr_w1",
        weaverNo: "ZJ26108",
        targetOrderIds: [childId, "6955000000000000102"],
        parentOrderIdByTarget: { [childId]: parentId },
        status: "pending_waybill_upload",
        waybills: [{ externalOrderId: "6955000000000000102", trackingNo: "YD888888888002", carrierCode: "yunda" }],
        updatedAt: Date.now() - 5000,
      },
    ]);
    const uploadedRows: Array<Record<string, unknown>> = [];
    const cloud = makeMockCloud({
      "admin.importDouyinLogistics": (p) => {
        uploadedRows.push(...((p.rows as Array<Record<string, unknown>>) ?? []));
        return { pickupScheduledUpdated: 1 };
      },
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
    });
    const transport = makeTransport({
      capturePassiveJson: makeCaptureByRoute({
        parcels: {
          code: 0,
          data: {
            list: [makeParcelJson("ZT888888888001", [{ orderId: parentId }], { express: "zhongtong" })],
          },
        },
        aftersales: { data: { total: 0, items: [] } },
      }),
      queryAftersalesByOrderIds: async () => makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", { data: { total: 0, items: [] } }),
    });
    const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: walPath, waybillRetryDelaysMs: [0] });
    await driver.executeDispatchWave({});
    assert.ok(uploadedRows.some((r) => r.externalOrderId === "6955000000000000102" && r.carrierCode === "yunda"), "WAL replay must preserve carrierCode");
    assert.equal(loadDispatchCheckpoints(walPath).length, 0, "WAL checkpoint should clear once childId matched via parentOrderIdByTarget");
  });

  // Immediate upload preserves carrierCode + parentOrderIdByTarget in WAL
  await withTempDir("wxtz-r3-imm-", async (dir) => {
    const walPath = path.join(dir, "wal.json");
    const uploadedRows: Array<Record<string, unknown>> = [];
    const cloud = makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({ groups: [group] }),
      "admin.importDouyinLogistics": (p) => {
        uploadedRows.push(...((p.rows as Array<Record<string, unknown>>) ?? []));
        return { pickupScheduledUpdated: 1 };
      },
    });
    const transport = makeTransport({
      queryAftersalesByOrderIds: async () => makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", { data: { total: 0, items: [] } }),
      executeOnlinePostGroup: async () =>
        makeSubmitRes([childId], "ZJ26108", ["YD555666777888"], "韵达快递", {
          capturedWaybills: [{ externalOrderId: childId, trackingNo: "YD555666777888", carrierCode: "yunda" }],
        }),
    });
    const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: walPath });
    await driver.executeDispatchWave({ mode: "full_auto" });
    assert.ok(uploadedRows.some((r) => r.externalOrderId === childId && r.carrierCode === "yunda"));
    const cps = loadDispatchCheckpoints(walPath);
    assert.equal(cps.length, 1);
    assert.deepEqual(cps[0]!.parentOrderIdByTarget, { [childId]: parentId });
    assert.equal(cps[0]!.waybills?.[0]?.carrierCode, "yunda");
  });

  // Backfill matches childId via parentOrderIdByTarget and preserves carrierCode
  await withTempDir("wxtz-r3-bf-", async (dir) => {
    const walPath = path.join(dir, "wal.json");
    const uploadedRows: Array<Record<string, unknown>> = [];
    const cloud = makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({ groups: [group] }),
      "admin.importDouyinLogistics": (p) => {
        uploadedRows.push(...((p.rows as Array<Record<string, unknown>>) ?? []));
        return { pickupScheduledUpdated: 1 };
      },
    });
    const transport = makeTransport({
      queryAftersalesByOrderIds: async () => makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", { data: { total: 0, items: [] } }),
      executeOnlinePostGroup: async () => makeSubmitRes([childId], "ZJ26108", [], "韵达快递"),
      capturePassiveJson: makeCaptureByRoute({
        parcels: {
          code: 0,
          data: { list: [makeParcelJson("YD999111222333", [{ orderId: parentId }], { express: "yunda" })] },
        },
      }),
    });
    const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: walPath, waybillRetryDelaysMs: [0] });
    const res = await driver.executeDispatchWave({ mode: "full_auto" });
    assert.equal(res.capturedWaybills, 1);
    assert.ok(uploadedRows.some((r) => r.externalOrderId === childId && r.trackingNo === "YD999111222333" && r.carrierCode === "yunda"));
    const cps = loadDispatchCheckpoints(walPath);
    assert.equal(cps[0]?.status, "submitted");
    assert.equal(cps[0]?.waybills?.[0]?.carrierCode, "yunda");
    assert.deepEqual(cps[0]?.parentOrderIdByTarget, { [childId]: parentId });
  });
});

test("[M4-05] runDispatchWaveWriter fails closed in full_auto when !exec.submitted despite green snapshots", async () => {
  const group = makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26108", orderIds: ["6956000000000000001"] });
  const snap = makeGoodSnap(["6956000000000000001"], "ZJ26108", "韵达快递");
  const transport = makeTransport({
    executeOnlinePostGroup: async () => ({
      ok: true,
      firstSnapshot: snap,
      secondSnapshot: snap,
      submitted: false,
      capturedTrackingNos: [],
    }),
  });
  const res = await withTestBrowserLock((lockToken) => runDispatchWaveWriter(
    {
      transport,
      locators: { writers: { onlinePost: {} } } as never,
      lockToken,
      groups: [group],
      liveRefundedOrderIds: [],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
    },
    { mode: "full_auto", maxConsecutiveFailures: 1 },
  ));
  assert.equal(res.dispatchedWeavers, 0);
  assert.equal(res.blockedExceptions, 1);
  assert.equal(res.haltedEarly, true);
  assert.equal(res.details?.[0]?.outcome, "blocked");
});

// ---------------------------------------------------------------------------
// M4-02 & M5-05: cancelScheduledPickup weaverNo, executeAutoReshipTasks, cancelOnlinePostPickup script
// ---------------------------------------------------------------------------
test("[M4-02][M5-05] cancelScheduledPickup threads weaverNo and executeAutoReshipTasks handles reshipped/already_picked_up/cancel_failed/rebook_failed/abort", async () => {
  const cancelCalls: Array<{ externalOrderId: string; trackingNo?: string; weaverNo?: string }> = [];
  const reshipCloudCalls: Array<{ action: string; payload: Record<string, unknown> }> = [];
  const tasks = [
    {
      packageId: "pkg_reship_ok",
      externalOrderIds: ["6957000000000000001"],
      weaverId: "usr_w1",
      weaverNo: "ZJ26101",
      doudianAddressAlias: "D1-ZJ26101-林姨",
      trackingNo: "YD111111111111",
      failedCarrierCode: "yunda",
      excludedCarriers: ["yunda"],
      blockedCarriers: [],
      preferJdUrgentRelay: false,
      reason: "快递员未上门",
    },
    {
      packageId: "pkg_reship_picked",
      externalOrderIds: ["6957000000000000002"],
      weaverId: "usr_w2",
      weaverNo: "ZJ26102",
      doudianAddressAlias: "D1-ZJ26102-陈姨",
      trackingNo: "YD222222222222",
      failedCarrierCode: "yunda",
      excludedCarriers: ["yunda"],
      blockedCarriers: [],
      preferJdUrgentRelay: false,
      reason: "超 6 小时未揽收",
    },
    {
      packageId: "pkg_reship_cancel_fail",
      externalOrderIds: ["6957000000000000003"],
      weaverId: "usr_w3",
      weaverNo: "ZJ26103",
      doudianAddressAlias: "D1-ZJ26103-张姨",
      trackingNo: "YD333333333333",
      failedCarrierCode: "yunda",
      excludedCarriers: ["yunda"],
      blockedCarriers: [],
      preferJdUrgentRelay: false,
      reason: "超 6 小时未揽收",
    },
    {
      packageId: "pkg_reship_rebook_fail",
      externalOrderIds: ["6957000000000000004"],
      weaverId: "usr_w4",
      weaverNo: "ZJ26104",
      doudianAddressAlias: "D1-ZJ26104-刘姨",
      trackingNo: "YD444444444444",
      failedCarrierCode: "yunda",
      excludedCarriers: ["yunda"],
      blockedCarriers: [],
      preferJdUrgentRelay: true,
      reason: "临近揽收红线",
    },
  ];
  const cloud = makeMockCloud(
    {
      "admin.getCopilotStateSnapshot": () => ({ autoReshipTasks: tasks }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      "admin.recordAutoReship": () => ({ shipment: { _id: "ship_pkg_reship_ok" } }),
      "admin.importDouyinLogistics": () => ({ shippedUpdated: 1 }),
    },
    (action, payload) => reshipCloudCalls.push({ action, payload }),
  );
  const transport = makeTransport({
    queryAftersalesByOrderIds: async () => makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", { data: { total: 0, items: [] } }),
    cancelOnlinePostPickup: async (p) => {
      cancelCalls.push({ externalOrderId: p.externalOrderId, trackingNo: p.trackingNo, weaverNo: p.weaverNo });
      if (p.externalOrderId === "6957000000000000002") return { outcome: "already_picked_up", trackingNo: p.trackingNo, detail: "快递已揽收" };
      if (p.externalOrderId === "6957000000000000003") return { outcome: "cancel_failed", trackingNo: p.trackingNo, detail: "网络抖动" };
      return { outcome: "cancelled", trackingNo: p.trackingNo, detail: "已取消" };
    },
    executeOnlinePostGroup: async ({ input }) => {
      if (input.dryRunReset) {
        const goodSnap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递");
        return { ok: true, firstSnapshot: goodSnap, secondSnapshot: goodSnap, submitted: false, resetDone: true, capturedTrackingNos: [] };
      }
      if ((input.targetOrderIds as readonly string[]).includes("6957000000000000004")) {
        const badSnap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "京东物流", { blockingAlerts: ["运费超上限"] });
        return { ok: false, firstSnapshot: badSnap, secondSnapshot: badSnap, submitted: false, capturedTrackingNos: [], error: "运费超上限" };
      }
      assert.ok(input.excludedCarriers?.includes("yunda"), "rebook must exclude failedCarrierCode");
      return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["ZT999888777666"], "中通快递", {
        capturedWaybills: [{ externalOrderId: input.targetOrderIds[0]!, trackingNo: "ZT999888777666", carrierCode: "zhongtong" }],
      });
    },
  });
  await withTempDir("wxtz-r3-reship-", async (tmpDir) => {
    const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: path.join(tmpDir, "dispatch-wal.json") });
    const res = await driver.executeAutoReshipTasks();
    assert.equal(res.attempted, 4);
    assert.equal(res.reshipped, 1);
    assert.equal(res.alreadyPickedUp, 1);
    assert.equal(res.failed, 2);
    assert.equal(cancelCalls.length, 4);
    assert.equal(cancelCalls[0]!.weaverNo, "ZJ26101");
    assert.deepEqual(res.details.map((d) => [d.packageId, d.outcome]), [
      ["pkg_reship_ok", "reshipped"],
      ["pkg_reship_picked", "already_picked_up"],
      ["pkg_reship_cancel_fail", "cancel_failed"],
      ["pkg_reship_rebook_fail", "rebook_failed"],
    ]);
    assert.equal(res.details[0]!.newTrackingNo, "ZT999888777666");
    assert.equal(res.details[0]!.newCarrierCode, "zhongtong");
    const recordCall = reshipCloudCalls.find((c) => c.action === "admin.recordAutoReship");
    assert.ok(recordCall, "must invoke admin.recordAutoReship on successful rebook");
    assert.equal(recordCall.payload.newTrackingNo, "ZT999888777666");
    assert.equal(recordCall.payload.newCarrierCode, "zhongtong");
    const pickedCall = reshipCloudCalls.find((c) => c.action === "admin.importDouyinLogistics");
    assert.ok(pickedCall, "must notify cloud via admin.importDouyinLogistics when already_picked_up");

    // shouldAbort stops immediately before attempting any task
    const aborted = await driver.executeAutoReshipTasks({ shouldAbort: () => true });
    assert.equal(aborted.attempted, 0);
  });
});

test("[M4-02][M5-05] cancelOnlinePostPickup generated script strips synthetic _\\d+, expands CANCELLED, avoids false already_picked_up, and fixes DOM poll", async () => {
  await withTempDir("wxtz-r3-cancel-script-", async (dir) => {
    const capturePath = path.join(dir, "captured_script.js");
    const fakeBin = createFakeEgoBin(
      dir,
      "ego-capture",
      `const fs = require("node:fs");
       let src = "";
       process.stdin.on("data", (c) => (src += c.toString("utf8")));
       process.stdin.on("end", () => {
         fs.writeFileSync(${JSON.stringify(capturePath)}, src, "utf8");
         const m = /writeFileSync\\(("[^"]+wxtz-ego-res-[^"]+\\.json")/.exec(src);
         if (m) fs.writeFileSync(JSON.parse(m[1]), JSON.stringify({ outcome: "cancelled", detail: "ok" }), "utf8");
       });`,
    );
    const transport = createEgoCliTransport({
      egoBinPath: fakeBin,
      doudianOrigin: "http://127.0.0.1:3905",
      persistentSession: false,
    });
    await assert.rejects(
      () =>
        withTestBrowserLock((lockToken) => transport.cancelOnlinePostPickup!({
          externalOrderId: "6958000000000000001_2" as unknown as DoudianOutboundOrderId,
          trackingNo: "YD123456789012",
          weaverNo: "ZJ26108",
          locators: { pageUrl: "http://127.0.0.1:3905/ffa/morder/logistics/online-post" } as never,
          lockToken,
        })),
      /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/,
    );
    await withTestBrowserLock((lockToken) => transport.cancelOnlinePostPickup!({
      externalOrderId: toOutboundDoudianOrderId("6958000000000000001_2"),
      trackingNo: "YD123456789012",
      weaverNo: "ZJ26108",
      locators: { pageUrl: "http://127.0.0.1:3905/ffa/morder/logistics/online-post" } as never,
      lockToken,
    }));
    const script = fs.readFileSync(capturePath, "utf8");
    const decoded = decodeStructuredEgoParamsFromScript<{ targetOid?: string; cancelledStatuses?: string[] }>(script);
    assert.equal(decoded?.targetOid, "6958000000000000001", "synthetic _2 suffix must be stripped");
    for (const tok of ["canceled", "cancelled", "buyer_canceled", "platform_canceled", "courier_canceled"]) {
      assert.ok(decoded?.cancelledStatuses?.includes(tok), `CANCELLED set must include ${tok}`);
    }
    assert.ok(!script.includes('!buttons.includes("cancel_online_send")) return buttons.length ? { handled: true, outcome: "already_picked_up"'), "must NOT return already_picked_up when !PICKED_UP.has(pkgStatus)");
    assert.ok(script.includes('!buttons.includes("cancel_online_send")) return { handled: false'));
    assert.ok(script.includes("(!isLoading && !afterRow && (hasExplicitEmptyState || visRows.length > 0))"), "DOM poll must wait until !afterRow");
  });
});

// ---------------------------------------------------------------------------
// M4-03 & M4-07: parseMeta parcel timestamps, +300s clock skew, pickBestCarrier budget preference
// ---------------------------------------------------------------------------
test("[M4-03][M4-07] parseMeta honors updateTime/fetchTrackingNoTime/shipTime without falling back to createTime on parcelCenter, deliveryTimeEnd has +300s buffer, and pickBestCarrier prefers in-budget desired carrier", () => {
  const oldCreateSec = 1_760_000_000;
  const freshShipSec = 1_764_500_000;

  // Parcel with only days-old createTime -> parsedCount must be 0 (never falls back to createTime)
  const noShipParcel = extractCaptureItemTimeBounds({
    data: { list: [{ trackNo: "YD1000000001", packageState: 1, createTime: oldCreateSec }] },
  }, "parcelCenter");
  assert.equal(noShipParcel.parsedCount, 0);
  assert.equal(noShipParcel.maxSec, null);

  // Parcel with fetchTrackingNoTime / fetch_tracking_no_time / updateTime / shipTime -> picks latest
  const withFresh = extractCaptureItemTimeBounds({
    data: {
      list: [
        { trackNo: "YD1000000001", createTime: oldCreateSec, fetchTrackingNoTime: freshShipSec },
        { trackNo: "YD1000000002", createTime: oldCreateSec, fetch_tracking_no_time: freshShipSec + 10 },
        { trackNo: "YD1000000003", createTime: oldCreateSec, shipTime: freshShipSec + 20 },
        { trackNo: "YD1000000004", createTime: oldCreateSec, updateTime: freshShipSec + 30 },
      ],
    },
  }, "parcelCenter");
  assert.equal(withFresh.parsedCount, 4);
  assert.equal(withFresh.minSec, freshShipSec);
  assert.equal(withFresh.maxSec, freshShipSec + 30);

  // deliveryTimeEnd forward clock-skew buffer +300s in DOUDIAN_DIRECT_REQUEST_JS
  const buildReq = new Function(`${DOUDIAN_DIRECT_REQUEST_JS}\nreturn buildDoudianDirectReq;`)() as (
    kind: string,
    idx: number,
    o: Record<string, unknown>,
  ) => { url: string };
  const req = buildReq("parcelCenter", 0, { nowSec: 1_764_500_000, parcelStartSec: 1_764_000_000, pkgState: "" });
  assert.ok(req.url.includes("deliveryTimeEnd=1764500300"), `expected +300s buffer in ${req.url}`);

  // M4-07: pickBestCarrier prefers desired carrier within effMax
  const pickBestCarrier = new Function(`${DOM_HELPERS_JS}\nreturn pickBestCarrier;`)() as (
    items: Array<{ code: string; priceFen: number; priceInfos?: Array<{ logistics_cost: number; insured_cost?: number }> }>,
    inp: Record<string, unknown>,
    fallbackRaw?: boolean,
  ) => { code: string; priceFen: number } | null;

  // Primary (yunda) over budget (750 > 600), fallback (zhongtong) fits (520 <= 600) -> picks zhongtong!
  const pick1 = pickBestCarrier(
    [
      { code: "yunda", priceFen: 750 },
      { code: "zhongtong", priceFen: 520 },
      { code: "yuantong", priceFen: 400 },
    ],
    { primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", maxFreightFen: 600, targetOrderIds: ["o1"] },
  );
  assert.equal(pick1?.code, "zhongtong");

  // Urgent JD relay lifts JD effMax to max(maxFreightFen, 950): JD at 900 fits effMax=950 -> picks jd!
  const pick2 = pickBestCarrier(
    [
      { code: "jd", priceFen: 900 },
      { code: "yunda", priceFen: 550 },
    ],
    { primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", preferJdUrgentRelay: true, maxFreightFen: 600, targetOrderIds: ["o1"] },
  );
  assert.equal(pick2?.code, "jd");

  // Urgent JD relay with JD at 1200 (> 950) and yunda at 550 (<= 600) -> skips over-budget JD, picks yunda!
  const pick3 = pickBestCarrier(
    [
      { code: "jd", priceFen: 1200 },
      { code: "yunda", priceFen: 550 },
    ],
    { primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", preferJdUrgentRelay: true, maxFreightFen: 600, targetOrderIds: ["o1"] },
  );
  assert.equal(pick3?.code, "yunda");

  // All desired carriers over budget -> falls back to first desired carrier (so Gate 4 flags freight_over_limit cleanly)
  const pick4 = pickBestCarrier(
    [
      { code: "yunda", priceFen: 850 },
      { code: "zhongtong", priceFen: 800 },
    ],
    { primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", maxFreightFen: 600, targetOrderIds: ["o1"] },
  );
  assert.equal(pick4?.code, "yunda");
});

// ---------------------------------------------------------------------------
// M4-08 & M4-09: locator hot-reload on mtimeMs, senderAddressTrigger priority, Track B capturedWaybills
// ---------------------------------------------------------------------------
test("[M4-08][M4-09] getLocators hot-reloads overridePath on mtimeMs change and extractDomWaybillsFromCdpAndRows extracts waybills from CDP + shipped rows", async () => {
  await withTempDir("wxtz-r3-loc-", async (dir) => {
    const overridePath = path.join(dir, "locators.override.json");
    const driver = new DoudianEgoCdpDriver({ transport: makeTransport(), overridePath });
    const initialTrigger = driver.getLocators().writers.onlinePost.senderAddressTrigger;
    assert.ok(initialTrigger);

    persistLocatorOverride(overridePath, "onlinePost", "senderAddressTrigger", "#custom-sender-v1");
    assert.equal(driver.getLocators().writers.onlinePost.senderAddressTrigger, "#custom-sender-v1");

    // Advance mtimeMs explicitly to test hot-reload without waiting for filesystem tick
    persistLocatorOverride(overridePath, "onlinePost", "senderAddressTrigger", "#custom-sender-v2");
    const st = fs.statSync(overridePath);
    fs.utimesSync(overridePath, st.atimeMs / 1000 + 10, st.mtimeMs / 1000 + 10);
    assert.equal(driver.getLocators().writers.onlinePost.senderAddressTrigger, "#custom-sender-v2");
  });

  // M4-09: partial CDP body covers order 1, shipped table row covers order 2 (mapped via parentOrderIdByTarget)
  const domRes = extractDomWaybillsFromCdpAndRows({
    targetOrderIds: ["6959000000000000101", "6959000000000000102"],
    parentOrderIdByTarget: { "6959000000000000102": "6959000000000000002" },
    cdpJsonBodies: [
      { code: 0, data: { sendcheck: "ok" } }, // noise body
      {
        code: 0,
        data: {
          success_deliver_list: [
            { sku_order_id: "6959000000000000101", tracking_no: "YD111000222333", logistics_company_code: "yunda" },
          ],
        },
      },
    ],
    scrapedRows: [
      { orderIds: ["6959000000000000002"], trackingNos: ["ZT444555666777"], carrierCode: "zhongtong" },
    ],
    fallbackCarrierCode: "韵达快递",
  });
  assert.deepEqual(domRes.capturedTrackingNos.sort(), ["YD111000222333", "ZT444555666777"]);
  assert.deepEqual(
    domRes.capturedWaybills.sort((a, b) => a.externalOrderId.localeCompare(b.externalOrderId)),
    [
      { externalOrderId: "6959000000000000101", trackingNo: "YD111000222333", carrierCode: "yunda" },
      { externalOrderId: "6959000000000000102", trackingNo: "ZT444555666777", carrierCode: "zhongtong" },
    ],
  );
});

// ---------------------------------------------------------------------------
// M5-03: Child C2 refund must not suppress sibling C1 closedOrderIds / dispatch
// ---------------------------------------------------------------------------
test("[M5-03] child refund C2 does not strip sibling C1 from closedOrderIds, commitDouyinBatchToCloud, or dispatch wave", async () => {
  const parentId = "6960000000000000001";
  const c1 = "6960000000000000101";
  const c2 = "6960000000000000102";

  // 1. parseDoudianAftersaleListJson
  const parsed = parseDoudianAftersaleListJson({
    data: {
      items: [
        { after_sale_info: { after_sale_status: 14, after_sale_status_desc: "售后关闭" }, order_info: { shop_order_id: parentId, sku_order_id: c1 } },
        { after_sale_info: { after_sale_status: 6, after_sale_status_desc: "待商家审核" }, order_info: { shop_order_id: parentId, sku_order_id: c2 } },
      ],
    },
  });
  assert.deepEqual(parsed.rows.map((r) => r.externalOrderId), [c2]);
  assert.deepEqual(parsed.closedOrderIds, [c1], "active child C2 must NOT strip closed sibling C1");

  // Parent-level active refund DOES strip closed child C1
  const parsedParentActive = parseDoudianAftersaleListJson({
    data: {
      items: [
        { after_sale_info: { after_sale_status: 14, after_sale_status_desc: "售后关闭" }, order_info: { shop_order_id: parentId, sku_order_id: c1 } },
        { after_sale_info: { after_sale_status: 6, after_sale_status_desc: "待商家审核" }, order_info: { shop_order_id: parentId } },
      ],
    },
  });
  assert.equal(parsedParentActive.closedOrderIds, undefined, "parent-level active refund must strip child C1 from closedOrderIds");

  // 2. commitDouyinBatchToCloud
  const sentClosedIds: string[] = [];
  const mockCloud = makeMockCloud({
    "admin.commitDouyinCsv": (p) => {
      if (Array.isArray(p.closedRefundExternalIds)) sentClosedIds.push(...(p.closedRefundExternalIds as string[]));
      return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 };
    },
  });
  await commitDouyinBatchToCloud({
    cloud: mockCloud,
    orderRows: [
      { externalOrderId: c1, parentExternalOrderId: parentId, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0001" },
      { externalOrderId: c2, parentExternalOrderId: parentId, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0002" },
    ],
    refundRows: [{ externalOrderId: c2, parentExternalOrderId: parentId, refundStatus: "refunding" }],
    closedRefundExternalIds: [c1],
  });
  assert.deepEqual(sentClosedIds, [c1], "child refund C2 must NOT suppress closedRefundExternalIds for sibling C1");

  // 3. egoCdpDriver targeted dispatch isolation: child refund C2 isolates C2 package only, NOT sibling C1 package
  const submittedOrderIds: string[] = [];
  const twoPkgGroup = makeDispatchGroup({
    weaverId: "usr_w1",
    weaverNo: "ZJ26108",
    orderIds: [c1, c2],
    packages: [
      { packageId: "pkg_c1", externalOrderIds: [c1], parentExternalOrderIds: [parentId], skuSummary: "TZ-SASA-01 × 1", buyerCity: "杭州市" },
      { packageId: "pkg_c2", externalOrderIds: [c2], parentExternalOrderIds: [parentId], skuSummary: "TZ-SASA-01 × 1", buyerCity: "杭州市" },
    ],
  });
  const dispatchCloud = makeMockCloud({
    "admin.listDoudianDispatchQueue": () => ({ groups: [twoPkgGroup] }),
    "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 }),
    "admin.importDouyinLogistics": () => ({ pickupScheduledUpdated: 1 }),
  });
  const dispatchTransport = makeTransport({
    queryAftersalesByOrderIds: async () =>
      makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", {
        data: {
          total: 1,
          items: [
            { after_sale_info: { after_sale_status: 6, after_sale_status_desc: "待商家审核" }, order_info: { shop_order_id: parentId, sku_order_id: c2 } },
          ],
        },
      }),
    executeOnlinePostGroup: async ({ input }) => {
      submittedOrderIds.push(...input.targetOrderIds);
      return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD666777888999"], "韵达快递", {
        capturedWaybills: input.targetOrderIds.map((id) => ({ externalOrderId: id, trackingNo: "YD666777888999", carrierCode: "yunda" })),
      });
    },
  });
  await withTempDir("wxtz-r3-m503-", async (tmpDir) => {
    const driver = new DoudianEgoCdpDriver({ transport: dispatchTransport, cloud: dispatchCloud, dispatchCheckpointPath: path.join(tmpDir, "dispatch-wal.json") });
    const wRes = await driver.executeDispatchWave({ mode: "full_auto" });
    assert.deepEqual(submittedOrderIds, [c1], "sibling C1 must still be dispatched when only child C2 is refunded");
    assert.equal(wRes.dispatchedWeavers, 1);
    assert.equal(wRes.blockedExceptions, 1);
  });
});

// ---------------------------------------------------------------------------
// M7-04: isBrowserNetworkHangError, pkill non-zero -> skipped, runDeltaProbe Stage-1 recovery
// ---------------------------------------------------------------------------
test("[M7-04] isBrowserNetworkHangError covers WebSocket/CDP/ECONNRESET/socket hang up/Browser closed/ERR_CONNECTION_REFUSED, and runDeltaProbe uses Stage-1 recovery", async () => {
  for (const msg of [
    "WebSocket connection lost",
    "CDP protocol error",
    "Browser disconnected unexpectedly",
    "read ECONNRESET",
    "socket hang up",
    "Browser closed by user",
    "net::ERR_CONNECTION_REFUSED",
  ]) {
    assert.equal(isBrowserNetworkHangError(new Error(msg)), true, `must classify "${msg}" as browser hang`);
  }
  assert.equal(isBrowserNetworkHangError(new Error("VALIDATION_ERROR: invalid sku")), false);

  // Verify runDeltaProbe invokes Stage-1 recovery when disabled via env -> fails cleanly instead of claiming recovered
  const prevPkill = process.env.WXTZ_DISABLE_BROWSER_PKILL;
  process.env.WXTZ_DISABLE_BROWSER_PKILL = "1";
  try {
    await withTempDir("wxtz-r3-hang-", async (dir) => {
      const countFile = path.join(dir, "count.txt");
      const fakeBin = createFakeEgoBin(
        dir,
        "ego-hang",
        `const fs = require("node:fs");
         const n = (fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) : 0) + 1;
         fs.writeFileSync(${JSON.stringify(countFile)}, String(n), "utf8");
         process.stderr.write("WebSocket disconnected");
         process.exit(1);`,
      );
      const transport = createEgoCliTransport({ egoBinPath: fakeBin, doudianOrigin: "http://127.0.0.1:3905", persistentSession: false });
      const rec = await transport.recoverBrowserNetwork!({ allowAppRestart: false });
      assert.equal(rec.recovered, false);
      assert.equal(rec.stage, "skipped");
      await assert.rejects(() => transport.runDeltaProbe!(), /WebSocket disconnected/);
      assert.equal(Number(fs.readFileSync(countFile, "utf8")), 1);
    });
  } finally {
    if (prevPkill === undefined) delete process.env.WXTZ_DISABLE_BROWSER_PKILL;
    else process.env.WXTZ_DISABLE_BROWSER_PKILL = prevPkill;
  }
});

// ---------------------------------------------------------------------------
// M7-05: resolveEffectiveWriteStage strictness & executeAddressModalPrefill write firewall
// ---------------------------------------------------------------------------
test("[M7-05] resolveEffectiveWriteStage fails closed to local on non-HTTPS/invalid URLs, enforces local > staging > prod, and executeAddressModalPrefill enforces address_sync", async () => {
  assert.equal(resolveEffectiveWriteStage({ cloudEndpointUrl: "", envStage: "prod" }), "local");
  assert.equal(resolveEffectiveWriteStage({ cloudEndpointUrl: "http://192.168.1.50:3880/wxtz-api", envStage: "prod" }), "local");
  assert.equal(resolveEffectiveWriteStage({ cloudEndpointUrl: "not-a-url", envStage: "prod" }), "local");
  assert.equal(resolveEffectiveWriteStage({ cloudEndpointUrl: PROD_DB, sourceCloudEndpointUrl: "http://10.0.0.5:3880/wxtz-api", envStage: "prod", sourceEnvStage: "prod" }), "local");
  assert.equal(resolveEffectiveWriteStage({ cloudEndpointUrl: STAGING_DB, envStage: "prod" }), "staging");
  assert.equal(resolveEffectiveWriteStage({ cloudEndpointUrl: PROD_DB, envStage: "prod", sourceCloudEndpointUrl: STAGING_DB, sourceEnvStage: "prod" }), "staging");
  assert.equal(resolveEffectiveWriteStage({ cloudEndpointUrl: PROD_DB, envStage: "prod" }), "prod");

  // executeAddressModalPrefill must block live Douyin writes on local DB and non-allowlisted weaver on staging DB
  const localTransport = createEgoCliTransport({
    doudianOrigin: LIVE_DOUDIAN,
    getCloudEndpointUrl: () => "http://127.0.0.1:3880/wxtz-api",
  });
  await assert.rejects(
    () =>
      withTestBrowserLock((lockToken) =>
        localTransport.executeAddressModalPrefill({
          input: {
            alias: "D1-ZJ26108-林姨",
            contactPhone: "13800001111",
            province: "浙江省",
            city: "杭州市",
            district: "西湖区",
            detail: "文三路100号1栋101室",
            smartFillLine: "D1-ZJ26108-林姨 13800001111 浙江省杭州市西湖区文三路100号1栋101室",
          },
          locators: { pageUrl: `${LIVE_DOUDIAN}/ffa/morder/logistics/address-list` } as never,
          lockToken,
        }),
      ),
    /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB.*address_sync/,
  );

  const stagingTransport = createEgoCliTransport({
    doudianOrigin: LIVE_DOUDIAN,
    getCloudEndpointUrl: () => STAGING_DB,
  });
  await assert.rejects(
    () =>
      withTestBrowserLock((lockToken) =>
        stagingTransport.executeAddressModalPrefill({
          input: {
            alias: "D1-ZJ26108-林姨",
            contactPhone: "13800001111",
            province: "浙江省",
            city: "杭州市",
            district: "西湖区",
            detail: "文三路100号1栋101室",
            smartFillLine: "D1-ZJ26108-林姨 13800001111 浙江省杭州市西湖区文三路100号1栋101室",
          },
          locators: { pageUrl: `${LIVE_DOUDIAN}/ffa/morder/logistics/address-list` } as never,
          lockToken,
        }),
      ),
    /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB.*ZJ26108/,
  );
});

// ---------------------------------------------------------------------------
// M8-07: stockDrawerWriter multi-SKU unknown stock guard & syncProductSafeStocks fallback clamp warning
// ---------------------------------------------------------------------------
test("[M8-07] stockDrawerWriter refuses blind write on multi-SKU unknown stock when allowAutoIncrease=false, and syncProductSafeStocks preserves currentShelfStock & lockStockNum clamp warning across drawer fallback", async () => {
  let drawerCalled = false;
  const drawerTransport = makeTransport({
    executeStockDrawerUpdate: async (p) => {
      drawerCalled = true;
      return { ok: true, skuCode: p.skuCode, productId: p.productId, readbackStock: p.targetStock };
    },
  });
  const drawerRes = await withTestBrowserLock((lockToken) => runStockDrawerSyncWriter(
    [{ skuCode: "TZ-MULTI-B", productId: "prod_multi_1", targetStock: 5, allowAutoIncrease: false }],
    {
      transport: drawerTransport,
      locators: { writers: { stockDrawer: {} } } as never,
      lockToken,
      currentProducts: [
        {
          productId: "prod_multi_1",
          title: "多规格商品",
          skuCode: "TZ-MULTI-PARENT",
          marketPriceFen: 5800,
          discountPriceFen: 5800,
          stockNum: 20,
          presellType: 0,
          deliveryDelayDay: 0,
          checkStatus: 3,
          status: 0,
        },
      ],
    },
  ));
  assert.equal(drawerCalled, false, "must NOT blindly write whole-product stock when per-SKU stock is unknown & allowAutoIncrease=false");
  assert.equal(drawerRes.updated, 0);
  assert.equal(drawerRes.details[0]?.action, "mismatch");
  assert.equal(drawerRes.readbackMismatches.length, 1);

  // syncProductSafeStocks fallback: passes currentShelfStock=10 (so decrease-only passes!) and preserves lockStockNum=4 clamp warning!
  const drawerInputs: Array<{ skuCode: string; targetStock: number }> = [];
  const fbTransport = makeTransport({
    capturePassiveJson: makeCaptureByRoute({
      goods: {
        code: 0,
        data: {
          list: [
            {
              product_id: "prod_clamp_1",
              name: "多规格锁仓商品",
              out_product_id: "TZ-CLAMP-PARENT",
              stock_num: 30,
              market_price: 5800,
              discount_price: 5800,
            },
          ],
        },
      },
    }),
    fetchProductSkuPreview: async (productId) => ({
      ok: true,
      productId,
      body: {
        code: 0,
        data: {
          product_id: productId,
          req_token: "tok_1",
          sku_lock_infos: {},
          spec_prices: [
            { id: "sku_1", code: "TZ-CLAMP-01", stock_num: 10, step_stock_num: 0, lock_stock_num: 4, sku_type: 0, spec_detail_ids: [1], price: 5800 },
          ],
        },
      },
    }),
    executeDirectStockUpdate: async (p) => ({
      ok: false,
      skuCode: p.skuCode,
      productId: p.productId,
      error: "direct stock api unsupported",
    }),
    executeStockDrawerUpdate: async (p) => {
      drawerInputs.push({ skuCode: p.skuCode, targetStock: p.targetStock });
      return { ok: true, skuCode: p.skuCode, productId: p.productId, previousStock: 10, readbackStock: p.targetStock };
    },
  });
  const driver = new DoudianEgoCdpDriver({ transport: fbTransport, previewPacingMs: 0 });
  const syncRes = await driver.syncProductSafeStocks([
    { skuCode: "TZ-CLAMP-01", productId: "prod_clamp_1", targetStock: 2, allowAutoIncrease: false },
  ]);
  assert.deepEqual(drawerInputs, [{ skuCode: "TZ-CLAMP-01", targetStock: 4 }], "drawer fallback must receive clamped targetStock=4 and pass currentShelfStock=10");
  assert.equal(syncRes.updated, 1);
  assert.ok(syncRes.readbackMismatches.some((m) => m.includes("TZ-CLAMP-01") && m.includes("锁仓")), `expected lockStockNum clamp warning in readbackMismatches, got: ${syncRes.readbackMismatches.join("; ")}`);
  assert.ok(syncRes.details.some((d) => d.skuCode === "TZ-CLAMP-01" && d.action === "updated" && d.message?.includes("钳位")));
});

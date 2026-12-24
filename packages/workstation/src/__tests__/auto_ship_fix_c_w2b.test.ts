import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import {
  COLLECTIONS,
  asFen,
  asOrderId,
  asPackageId,
  asUserId,
  parseDouyinSpreadsheetBuffer,
  type ExternalOrderIndexDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type ShipmentDoc,
  type UserDoc, asSkuCode, asTrackingNo,
} from "@wxtz/shared";
import {
  buildDoudianDispatchQueue,
  commitDouyinImport,
  externalOrderIndexId,
  mustTransitionDoc,
  reconcileDouyinShippingBills,
  shipmentId,
} from "@wxtz/cloud";
import { SalesChannelAdapter, shouldRethrowWithoutXlsxFallback } from "../channelRouter.ts";
import { scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import { commitDouyinBatchToCloud } from "../domainHelpers.ts";
import {
  assertValidAftersaleCapture,
  assertValidOrderCapture,
  DoudianEgoCdpDriver,
} from "../drivers/egoCdpDriver.ts";
import {
  parseDoudianAftersaleListJson,
  parseDoudianOrderSearchListJson,
  parseDoudianParcelCenterJson,
  parseDoudianShippingBillJson,
} from "../jsonParsers.ts";
import { DispatchWalStuckError, loadDispatchCheckpoints, saveDispatchCheckpoints } from "../stateStore.ts";
import {
  makeAftersaleJson,
  makeCapture,
  makeCaptureByRoute,
  makeDeltaProbe,
  makeDispatchGroup,
  makeGoodSnap,
  makeMockAdapter,
  makeMockCloud,
  makeOkCap,
  makeOrderJson,
  makeParcelJson,
  makeSeededCloud,
  makeTransport,
  withTempDir,
} from "./_helpers.ts";

const NOW = 1_764_200_000_000;

function buildUnencryptedZip(fileName: string, content: Buffer): Buffer {
  const nameBuf = Buffer.from(fileName, "utf8");
  const compressed = zlib.deflateRawSync(content);
  const crc = zlib.crc32(content);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt16LE(0x0800, 6);
  lh.writeUInt16LE(8, 8);
  lh.writeUInt32LE(crc, 14);
  lh.writeUInt32LE(compressed.length, 18);
  lh.writeUInt32LE(content.length, 22);
  lh.writeUInt16LE(nameBuf.length, 26);

  const ch = Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50, 0);
  ch.writeUInt16LE(20, 4);
  ch.writeUInt16LE(20, 6);
  ch.writeUInt16LE(0x0800, 8);
  ch.writeUInt16LE(8, 10);
  ch.writeUInt32LE(crc, 16);
  ch.writeUInt32LE(compressed.length, 20);
  ch.writeUInt32LE(content.length, 24);
  ch.writeUInt16LE(nameBuf.length, 28);
  ch.writeUInt32LE(0, 42);

  const cdOffset = lh.length + nameBuf.length + compressed.length;
  const cdSize = ch.length + nameBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([lh, nameBuf, compressed, ch, nameBuf, eocd]);
}

test("W2B-01 (S1-1 / S6-1): same-batch new order + refund atomically intercepts confirmed & pending_review orders", async (t) => {
  await t.test("DoudianEgoCdpDriver.pullOrdersAndAftersales", async () => {
    const { db, cloud } = await makeSeededCloud(NOW);
    const oidConfirmed = "6950000000000001001";
    const oidPending = "6950000000000001002";
    const driver = new DoudianEgoCdpDriver({
      cloud,
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          orders: {
            code: 0,
            total: 2,
            data: [
              makeOrderJson(oidConfirmed, "TZ-SASA-01"),
              makeOrderJson(oidPending, "TZ-SASA-01", {
                receiver_info: { post_receiver: "陈*", post_tel: "139****0002", post_addr: { province: "浙江省", city: "宁波市" } },
              }),
            ],
          },
          aftersales: {
            code: 0,
            data: {
              total: 2,
              items: [
                makeAftersaleJson(oidConfirmed, 12, { after_sale_status_desc: "退款成功" }),
                makeAftersaleJson(oidPending, 6, { after_sale_status_desc: "待商家处理" }),
              ],
            },
          },
        }),
      }),
    });

    await driver.pullOrdersAndAftersales({ forceFull: true });

    const idx1 = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", oidConfirmed));
    const idx2 = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", oidPending));
    assert.ok(idx1 && idx2);
    const pkg1 = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx1.packageId);
    const ord1 = await db.get<OrderDoc>(COLLECTIONS.ORDERS, idx1.orderId);
    const pkg2 = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx2.packageId);
    assert.equal(pkg1?.status, "cancelled_full");
    assert.equal(ord1?.status, "refunded");
    assert.equal(pkg2?.aftersaleState, "pending_review");
  });

  await t.test("commitDouyinBatchToCloud intercepts new order matched via parentExternalOrderId", async () => {
    const { db, cloud } = await makeSeededCloud(NOW);
    const parentId = "6948000000000001900";
    const childConfirmed = "6948000000000001901";
    const childPending = "6948000000000001902";

    await commitDouyinBatchToCloud({
      cloud,
      doudianShopId: "D1",
      autoDispatchNow: false,
      orderRows: [
        { externalOrderId: childConfirmed, parentExternalOrderId: parentId, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "张*", maskedPhone: "138****1901" },
        { externalOrderId: childPending, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "李*", maskedPhone: "138****1902" },
      ],
      refundRows: [
        { externalOrderId: parentId, refundStatus: "refunded", stage: "confirmed", reason: "买家极速退款" },
        { externalOrderId: childPending, refundStatus: "refunding", stage: "pending_review", reason: "买家申请退款" },
      ],
    });

    const idxC = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", childConfirmed));
    const idxP = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", childPending));
    assert.ok(idxC && idxP);
    const pkgC = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idxC.packageId);
    const pkgP = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idxP.packageId);
    assert.equal(pkgC?.status, "cancelled_full");
    assert.equal(pkgP?.aftersaleState, "pending_review");
  });
});

async function stepPkgToReadyToShip(
  db: Parameters<typeof mustTransitionDoc>[0],
  pkg: OrderPackageDoc,
  now: number,
  patch: Partial<Omit<OrderPackageDoc, "_id" | "status" | "version">> = {},
): Promise<OrderPackageDoc> {
  const path = ["confirming", "waiting_dispatch", "offered", "making", "ready_to_ship"] as const;
  const start = (path as readonly OrderPackageDoc["status"][]).indexOf(pkg.status);
  assert.ok(start >= 0, `Unexpected package status ${pkg.status}`);
  let cur = pkg;
  for (let i = start + 1; i < path.length; i++) {
    cur = await mustTransitionDoc(db, COLLECTIONS.ORDER_PACKAGES, cur, path[i]!, i === path.length - 1 ? patch : undefined, now);
  }
  return cur;
}

test("W2B-02 (S6-2): closed parent aftersale + active child refund in same pull must NOT auto-unfreeze package", async () => {
  const parentId = "6948000000000002000";
  const childId = "6948000000000002001";
  const { db, cloud } = await makeSeededCloud(NOW);
  const weavers = await db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live" });
  const weaverId = weavers[0]!._id;

  await commitDouyinImport(db, {
    orderRows: [{ externalOrderId: childId, parentExternalOrderId: parentId, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****2001" }],
    refundRows: [],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: NOW - 3600_000,
    nowUtcMs: NOW - 3600_000,
  });
  const idx = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", childId));
  assert.ok(idx);
  const pkg = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId))!;
  await stepPkgToReadyToShip(db, pkg, NOW - 3600_000, { assignedWeaverId: asUserId(weaverId), acceptedAt: NOW - 3600_000 });
  assert.equal((await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId(pkg._id), packageId: pkg._id, fulfillMode: "douyin_online", carrierCode: "yunda", pickupRetryCount: 0, status: "ready_to_ship", version: 1, updatedAt: NOW - 1800_000,
  })).inserted, true);

  const parsed = parseDoudianAftersaleListJson({
    data: {
      total: 2,
      items: [
        { after_sale_info: { after_sale_status: 14, after_sale_status_desc: "售后关闭" }, order_info: { shop_order_id: parentId } },
        { after_sale_info: { after_sale_status: 6, after_sale_status_desc: "待商家处理" }, order_info: { shop_order_id: parentId }, sku_order_info: { sku_order_id: childId } },
      ],
    },
  });
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0]?.parentExternalOrderId, parentId);
  assert.equal((parsed.closedOrderIds ?? []).includes(parentId), false);

  await commitDouyinBatchToCloud({
    cloud,
    doudianShopId: "D1",
    orderRows: [],
    refundRows: parsed.rows,
    closedRefundExternalIds: [parentId, ...(parsed.closedOrderIds ?? [])],
  });

  const pkgAfter = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  const queue = await buildDoudianDispatchQueue(db, { shopId: "D1", nowUtcMs: NOW });
  const queuedOrderIds = queue.flatMap((g) => g.packages.flatMap((p) => p.externalOrderIds));
  assert.equal(pkgAfter?.aftersaleState, "pending_review");
  assert.equal(queuedOrderIds.includes(childId), false);
});

test("W2B-03 (S1-6 / S6-3): parseDoudianAftersaleListJson uses classifyDoudianAftersaleStage for statusCode=27 & statusCode=29", async (t) => {
  const { db } = await makeSeededCloud(NOW);
  const oid27 = "6950000000000006027";
  const oid29 = "6950000000000006029";

  await commitDouyinImport(db, {
    orderRows: [
      { externalOrderId: oid27, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "甲*", maskedPhone: "138****6027" },
      { externalOrderId: oid29, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "乙*", maskedPhone: "138****6029" },
    ],
    refundRows: [],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: NOW + 3_600_000,
    nowUtcMs: NOW,
  });

  await t.test("statusCode=27 freezes as pending_review and unfreezes on status=14", async () => {
    const parsed27 = parseDoudianAftersaleListJson({
      code: 0,
      data: {
        total: 1,
        items: [{
          after_sale_info: { after_sale_status: 27, after_sale_status_tag: { text: "商家已拒绝" }, related_id: oid27 },
          order_info: { shop_order_id: oid27 },
        }],
      },
    });
    assert.equal(parsed27.rows[0]?.stage, "pending_review");
    await commitDouyinImport(db, { orderRows: [], refundRows: parsed27.rows, dispatchableAtMs: NOW + 3_600_000, nowUtcMs: NOW + 1000 });
    const parsed14 = parseDoudianAftersaleListJson({
      code: 0,
      data: {
        total: 1,
        items: [{
          after_sale_info: { after_sale_status: 14, after_sale_status_desc: "售后关闭", related_id: oid27 },
          order_info: { shop_order_id: oid27 },
        }],
      },
    });
    await commitDouyinImport(db, {
      orderRows: [],
      refundRows: [],
      closedRefundExternalIds: parsed14.closedOrderIds ?? [],
      confirmZeroRefundsToday: true,
      dispatchableAtMs: NOW + 3_600_000,
      nowUtcMs: NOW + 2000,
    });
    const idx27 = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", oid27));
    const pkg27 = idx27 ? await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx27.packageId) : null;
    assert.equal(pkg27?.status, "confirming");
    assert.equal(pkg27?.aftersaleState, undefined);
  });

  await t.test("statusCode=29 stays active pending_review, NOT closed", async () => {
    const parsed29 = parseDoudianAftersaleListJson({
      code: 0,
      data: {
        total: 1,
        items: [{
          after_sale_info: { after_sale_status: 29, after_sale_status_tag: { text: "商家已拒绝" }, related_id: oid29 },
          order_info: { shop_order_id: oid29 },
        }],
      },
    });
    assert.equal(parsed29.rows.length, 1);
    assert.equal(parsed29.rows[0]?.stage, "pending_review");
    assert.equal(parsed29.closedOrderIds, undefined);
  });
});

test("W2B-04 (S1-3): unchanged non-empty aftersales CSV still pairs with new orders CSV, while skipping when no new orders exist", async () => {
  const { cloud } = await makeSeededCloud(NOW);
  await withTempDir("wxtz-w2b-s1-3-", async (hotDir) => {
    const aftersalesCsv = "\uFEFF子订单编号,售后状态,售后原因\r\n6950000000000003999,待商家处理,不想要了\r\n";
    const orders1Csv = "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n6950000000000003001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****3001\r\n";
    fs.writeFileSync(path.join(hotDir, "orders_1.csv"), orders1Csv, "utf8");
    fs.writeFileSync(path.join(hotDir, "aftersales_1.csv"), aftersalesCsv, "utf8");

    const r1 = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud, doudianShopId: "D1" });
    assert.equal(r1.committedOrders, 1);

    const orders2Csv = orders1Csv + "6950000000000003002,TZ-SASA-01,1,58.00,浙江省,杭州市,王*,139****3002\r\n";
    fs.writeFileSync(path.join(hotDir, "orders_2.csv"), orders2Csv, "utf8");
    fs.writeFileSync(path.join(hotDir, "aftersales_2.csv"), aftersalesCsv, "utf8");

    const r2 = await scanAndIngestCsvHotFolder({
      hotFolderDir: hotDir,
      cloud,
      doudianShopId: "D1",
      processedHashes: r1.nextProcessedHashes,
    });
    assert.equal(r2.deferredUnpairedOrders.length, 0);
    assert.equal(r2.committedOrders, 2);

    fs.writeFileSync(path.join(hotDir, "aftersales_3.csv"), aftersalesCsv, "utf8");
    let invokeCount = 0;
    const spyCloud = makeMockCloud({ "admin.commitDouyinCsv": () => { invokeCount++; return {}; } });
    const r3 = await scanAndIngestCsvHotFolder({
      hotFolderDir: hotDir,
      cloud: spyCloud,
      doudianShopId: "D1",
      processedHashes: r2.nextProcessedHashes,
    });
    assert.equal(invokeCount, 0);
    assert.equal(r3.skippedDuplicateFiles, 1);
  });
});

test("W2B-05 (S1-4): csvHotFolder ingests unencrypted .zip order export and fails closed on corrupt/encrypted .zip", async () => {
  const { cloud } = await makeSeededCloud(NOW);
  const ordersCsv = "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n6950000000000004001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****4001\r\n";
  const zipBuf = buildUnencryptedZip("orders_export_101.csv", Buffer.from(ordersCsv, "utf8"));
  assert.equal(parseDouyinSpreadsheetBuffer(zipBuf, "orders_export_101.zip", (b) => zlib.inflateRawSync(b)).kind, "orders");

  await withTempDir("wxtz-w2b-s1-4-", async (hotDir) => {
    fs.writeFileSync(path.join(hotDir, "orders_export_101.zip"), zipBuf);
    fs.writeFileSync(path.join(hotDir, "aftersales_export_101.csv"), "\uFEFF子订单编号,售后状态,售后原因\r\n", "utf8");

    const res = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud, doudianShopId: "D1" });
    assert.equal(res.committedOrders, 1);

    const encZip = Buffer.from(zipBuf);
    const cdOffset = encZip.readUInt32LE(encZip.length - 6);
    encZip.writeUInt16LE(0x0801, 6);
    encZip.writeUInt16LE(0x0801, cdOffset + 8);
    fs.writeFileSync(path.join(hotDir, "encrypted_orders.zip"), encZip);
    const resEnc = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud, doudianShopId: "D1", processedHashes: res.nextProcessedHashes });
    assert.equal(resEnc.committedOrders, 0);
    assert.ok(resEnc.errors.some((e) => /加密/.test(e)));
  });
});

test("W2B-06 (S1-7): assertValidOrderCapture & assertValidAftersaleCapture fail-closed on missing items or multi-chunk truncation", async (t) => {
  await t.test("orderList empty data with total=50 fails closed", () => {
    const orderCap = makeCapture("https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up", [
      { url: "https://fxg.jinritemai.com/api/order/searchlist?page=0", status: 200, body: { code: 0, total: 50, data: [] } },
    ], { truncated: false, stopReason: "completed", totalReported: 50 });
    assert.throws(() => assertValidOrderCapture(orderCap, "抓单拦退"), /不完整|truncated/);
  });

  await t.test("multi-chunk aftersale page=1 responses with missing items fail closed", () => {
    const multiChunkCap = makeCapture("https://fxg.jinritemai.com/ffa/maftersale/aftersale/list", [
      {
        url: "https://fxg.jinritemai.com/after_sale/pc/list?page=1&pageSize=100",
        status: 200,
        body: { code: 0, data: { total: 10, items: Array.from({ length: 10 }, (_, i) => makeAftersaleJson(`69500000000000070${String(i).padStart(2, "0")}`, 6)) } },
      },
      {
        url: "https://fxg.jinritemai.com/after_sale/pc/list?page=1&pageSize=100",
        status: 200,
        body: { code: 0, data: { total: 5, has_more: false, items: [makeAftersaleJson("6950000000000007100", 6)] } },
      },
    ], { truncated: false, stopReason: "completed" });
    assert.throws(() => assertValidAftersaleCapture(multiChunkCap, "发前精准退单核对"), /不完整|truncated/);
  });

  await t.test("aftersale totalReported > totalRawItems fails closed even without page query param", () => {
    const multiCap = makeCapture("https://fxg.jinritemai.com/ffa/maftersale/aftersale/list", [
      { url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { total: 10, items: Array.from({ length: 10 }, (_, i) => makeAftersaleJson(`69500000000000072${String(i).padStart(2, "0")}`, 6)) } } },
      { url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { total: 5, items: [makeAftersaleJson("6950000000000007300", 6)] } } },
    ], { truncated: false, stopReason: "completed", totalReported: 15 });
    assert.throws(() => assertValidAftersaleCapture(multiCap, "发前精准退单核对"), /不完整|truncated/);
  });
});

test("W2B-07 (S1-8): delta probe does NOT short-circuit when aftersaleWaitAuditCount changes 1->0 or aftersaleCategoryCounts changes", async () => {
  let probeCall = 0;
  let aftersaleFetchCalls = 0;
  const top5Sig = "as1:6:100|as2:6:99|as3:6:98|as4:6:97|as5:6:96";
  const probes = [
    makeDeltaProbe({
      stockUpOrders: 0, aftersaleWaitAuditCount: 1, aftersalePlatformAutoCount: 0,
      aftersaleAggregateTotal: 1, aftersaleListTotal: 6, latestAftersaleId: top5Sig,
      aftersaleCategoryCounts: { wait_audit: 1, wait_return: 0 },
    }),
    makeDeltaProbe({
      stockUpOrders: 0, aftersaleWaitAuditCount: 0, aftersalePlatformAutoCount: 0,
      aftersaleAggregateTotal: 1, aftersaleListTotal: 6, latestAftersaleId: top5Sig,
      aftersaleCategoryCounts: { wait_audit: 0, wait_return: 1 },
    }),
    makeDeltaProbe({
      stockUpOrders: 0, aftersaleWaitAuditCount: 0, aftersalePlatformAutoCount: 0,
      aftersaleAggregateTotal: 1, aftersaleListTotal: 6, latestAftersaleId: top5Sig,
      aftersaleCategoryCounts: { wait_audit: 0, wait_return: 2 },
    }),
    makeDeltaProbe({
      stockUpOrders: 0, aftersaleWaitAuditCount: 0, aftersalePlatformAutoCount: 0,
      aftersaleAggregateTotal: 1, aftersaleListTotal: 6, latestAftersaleId: top5Sig,
      aftersaleCategoryCounts: { wait_audit: 0, wait_return: 2 },
    }),
  ];
  const driver = new DoudianEgoCdpDriver({
    transport: makeTransport({
      runDeltaProbe: async () => probes[probeCall++]!,
      capturePassiveJson: async (p) => {
        if (p.directFetchKind === "aftersaleList") {
          aftersaleFetchCalls++;
          return makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", { code: 0, data: { total: 0, items: [] } }, { pagesCaptured: 1, newestItemEpochSec: 1764200000 });
        }
        return makeOkCap("https://fxg.jinritemai.com/api/order/searchlist", { code: 0, total: 0, data: [] }, { pagesCaptured: 1 });
      },
    }),
  });

  let syncedProbe = undefined;
  await driver.pullOrdersAndAftersales({ onSyncedDeltaProbe: (s) => { syncedProbe = s; } });
  assert.equal(aftersaleFetchCalls, 1);

  const res2 = await driver.pullOrdersAndAftersales({ priorDeltaProbe: syncedProbe, onSyncedDeltaProbe: (s) => { syncedProbe = s; } });
  assert.equal(res2.captureMetrics?.deltaProbeShortCircuited, undefined);
  assert.equal(aftersaleFetchCalls, 2);

  const res3 = await driver.pullOrdersAndAftersales({ priorDeltaProbe: syncedProbe, onSyncedDeltaProbe: (s) => { syncedProbe = s; } });
  assert.equal(res3.captureMetrics?.deltaProbeShortCircuited, undefined);
  assert.equal(aftersaleFetchCalls, 3);

  const res4 = await driver.pullOrdersAndAftersales({ priorDeltaProbe: syncedProbe });
  assert.equal(res4.captureMetrics?.deltaProbeShortCircuited, true);
  assert.equal(aftersaleFetchCalls, 3);
});

test("W2B-08 (S1-9): order missing skuCode still fetches aftersaleList and commits refunds before throwing", async () => {
  const { db, cloud } = await makeSeededCloud(NOW);
  const oidShip = "6950000000000009001";
  await commitDouyinImport(db, {
    orderRows: [{ externalOrderId: oidShip, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****9001" }],
    refundRows: [],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: NOW,
    nowUtcMs: NOW,
  });
  const idx = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", oidShip));
  assert.ok(idx);
  const pkg = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId))!;
  await stepPkgToReadyToShip(db, pkg, NOW);
  assert.equal((await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId(pkg._id), packageId: pkg._id, fulfillMode: "douyin_online", trackingNo: asTrackingNo("YD900100001"), pickupRetryCount: 0, status: "pickup_scheduled", version: 1, updatedAt: NOW,
  })).inserted, true);

  let aftersaleCalls = 0;
  const driver = new DoudianEgoCdpDriver({
    cloud,
    transport: makeTransport({
      capturePassiveJson: async (p) => {
        if (p.directFetchKind === "orderList") {
          return makeOkCap("https://fxg.jinritemai.com/api/order/searchlist", {
            code: 0,
            total: 1,
            data: [{ shop_order_id: "6950000000000009999", order_status: 2, pay_amount: 1000, product_item: [{ item_order_id: "6950000000000009999", product_name: "赠品无编码", combo_num: 1, pay_amount: 1000 }] }],
          });
        }
        aftersaleCalls++;
        return makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", {
          code: 0,
          data: { total: 1, items: [makeAftersaleJson(oidShip, 12, { after_sale_status_desc: "退款成功" })] },
        });
      },
    }),
  });

  const missingPullRes = await driver.pullOrdersAndAftersales({ forceFull: true });
  assert.equal(missingPullRes.ordersCount, 0);
  assert.deepEqual(missingPullRes.missingSkuOrderIds, ["6950000000000009999"]);
  const pkgAfter = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  const missingIdx = await db.get(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "6950000000000009999"));
  assert.equal(aftersaleCalls, 1);
  assert.equal(missingIdx, null);
  assert.equal(pkgAfter?.aftersaleState, "cancel_pickup_pending");
});

test("W2B-09 (S3-2b): onAfterWeaverSubmitted excludes failedOrderIds before single-order fallback", async () => {
  const childId = "6948200000000000011";
  await withTempDir("wxtz-w2b-s3-2-", async (dir) => {
    const walPath = path.join(dir, "wal.json");
    const uploadedRows: unknown[] = [];
    const cloud = makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({ groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26108", orderIds: [childId] })] }),
      "admin.importDouyinLogistics": (p) => { uploadedRows.push(...((p.rows as unknown[]) ?? [])); return { pickupScheduledUpdated: 1 }; },
    });
    const snap = makeGoodSnap([childId], "ZJ26108", "韵达快递");
    const transport = makeTransport({
      queryAftersalesByOrderIds: async () => makeCapture("https://fxg.jinritemai.com/ffa/maftersale/aftersale/list", [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { items: [], total: 0 } } }]),
      executeOnlinePostGroup: async () => ({
        ok: false, firstSnapshot: snap, secondSnapshot: snap, submitted: true,
        capturedTrackingNos: ["YD2000000002"],
        failedOrderIds: [childId],
        error: "部分下单失败：发货接口返回失败",
      }),
    });
    const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: walPath, waybillRetryDelaysMs: [0] });
    await driver.executeDispatchWave({ mode: "full_auto" });
    assert.deepEqual(uploadedRows, []);
    assert.notEqual(loadDispatchCheckpoints(walPath)[0]?.status, "submitted");
  });
});

test("W2B-10 (S3-4 part 2): WAL recovery & post-dispatch backfill match synthetic _1/_2 child IDs via parentExternalOrderId", async (t) => {
  const parentId = "6948400000000000001";
  const parsed = parseDoudianOrderSearchListJson({
    code: 0,
    total: 1,
    data: [{
      shop_order_id: parentId,
      order_status: 2,
      pay_amount: 11600,
      receiver_info: { post_receiver: "王*", post_tel: "139****1234", post_addr: { province: "浙江省", city: "杭州市" } },
      product_item: [
        { merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
        { merchant_sku_code: "TZ-MOMO-01", combo_num: 1, pay_amount: 5800 },
      ],
    }],
  });
  assert.equal(parsed.rows.length, 0);
  assert.equal(parsed.skippedMissingChildIdCount, 1);
  assert.deepEqual(parsed.missingChildIdOrderIds, [parentId]);
  const syntheticIds = [`${parentId}_1`, `${parentId}_2`];

  await t.test("WAL crash recovery clears synthetic IDs when parcelCenter returns parent shop_order_id", async () => {
    await withTempDir("wxtz-w2b-s3-4a-", async (dir) => {
      const walPath = path.join(dir, "wal.json");
      saveDispatchCheckpoints(walPath, [{
        weaverId: "usr_w1", weaverNo: "ZJ26108", targetOrderIds: syntheticIds, status: "submitting", updatedAt: Date.now() - 60_000,
      }]);
      const cloud = makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
        "admin.importDouyinLogistics": () => ({ pickupScheduledUpdated: 1 }),
      });
      const transport = makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          parcels: { code: 0, data: { list: [makeParcelJson("YD4000000001", [parentId])] } },
          aftersales: { code: 0, data: { items: [], total: 0 } },
        }),
      });
      const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: walPath, waybillRetryDelaysMs: [0] });
      await assert.doesNotReject(() => driver.executeDispatchWave({ mode: "full_auto" }), DispatchWalStuckError);
      assert.equal(loadDispatchCheckpoints(walPath).length, 0);
    });
  });

  await t.test("post-dispatch parcelCenter backfill resolves synthetic IDs from parent shop_order_id", async () => {
    await withTempDir("wxtz-w2b-s3-4b-", async (dir) => {
      const walPath = path.join(dir, "wal.json");
      const uploaded: Array<{ externalOrderId: string; trackingNo: string }> = [];
      const cloud = makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26108", orderIds: syntheticIds })] }),
        "admin.importDouyinLogistics": (p) => { uploaded.push(...((p.rows as typeof uploaded) ?? [])); return { pickupScheduledUpdated: 2 }; },
      });
      const snap = makeGoodSnap(syntheticIds, "ZJ26108", "韵达快递");
      const transport = makeTransport({
        queryAftersalesByOrderIds: async () => makeCapture("https://fxg.jinritemai.com/ffa/maftersale/aftersale/list", [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { items: [], total: 0 } } }]),
        capturePassiveJson: makeCaptureByRoute({
          parcels: { code: 0, data: { list: [makeParcelJson("YD4000000002", [parentId])] } },
        }),
        executeOnlinePostGroup: async () => ({
          ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: true, capturedTrackingNos: [],
        }),
      });
      const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: walPath, waybillRetryDelaysMs: [0] });
      const res = await driver.executeDispatchWave({ mode: "full_auto" });
      assert.equal(res.unresolvedWaybillOrderIds, undefined);
      assert.deepEqual(uploaded.map((r) => r.externalOrderId).sort(), [...syntheticIds].sort());
    });
  });
});

test("W2B-11 (S3-10): partial backfill WAL update preserves previously captured immediate waybills", async () => {
  const o1 = "6949000000000000001";
  const o2 = "6949000000000000002";
  const o3 = "6949000000000000003";
  await withTempDir("wxtz-w2b-s3-10-", async (dir) => {
    const walPath = path.join(dir, "wal.json");
    const cloud = makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({ groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26108", orderIds: [o1, o2, o3] })] }),
      "admin.importDouyinLogistics": () => ({ pickupScheduledUpdated: 1 }),
    });
    const snap = makeGoodSnap([o1, o2, o3], "ZJ26108", "韵达快递", { estimatedFreightFen: 1260, perPackageFreightFen: [420, 420, 420] });
    const transport = makeTransport({
      queryAftersalesByOrderIds: async () => makeCapture("https://fxg.jinritemai.com/ffa/maftersale/aftersale/list", [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { items: [], total: 0 } } }]),
      capturePassiveJson: makeCaptureByRoute({
        parcels: { code: 0, data: { list: [makeParcelJson("YD9000000002", [o2])] } },
      }),
      executeOnlinePostGroup: async () => ({
        ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: true,
        capturedTrackingNos: ["YD9000000001"],
        capturedWaybills: [{ externalOrderId: o1, trackingNo: "YD9000000001" }],
      }),
    });
    const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: walPath, waybillRetryDelaysMs: [0] });
    const res = await driver.executeDispatchWave({ mode: "full_auto" });
    assert.deepEqual(res.unresolvedWaybillOrderIds, [o3]);

    const cp = loadDispatchCheckpoints(walPath).find((c) => c.weaverId === "usr_w1");
    assert.ok(cp);
    const savedIds = (cp.waybills ?? []).map((w) => w.externalOrderId).sort();
    assert.deepEqual(savedIds, [o1, o2]);
  });
});

test("W2B-12 (S6-12): pre-dispatch queryAftersalesByOrderIds commits refunds to cloud and isolates refunded groups so healthy weavers still dispatch", async () => {
  const o1 = "6948000000000012001";
  const o2 = "6948000000000012002";
  const o3 = "6948000000000012003";
  const committedRefundIds: string[] = [];
  const submittedWeavers: string[] = [];
  let queueFetchCount = 0;

  const cloud = makeMockCloud({
    "admin.listDoudianDispatchQueue": () => {
      queueFetchCount++;
      if (queueFetchCount === 1) {
        return {
          groups: [
            makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: [o1] }),
            makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: [o2] }),
            makeDispatchGroup({ weaverId: "usr_w3", weaverNo: "ZJ26103", orderIds: [o3] }),
          ],
        };
      }
      return {
        groups: [
          makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: [o2] }),
          makeDispatchGroup({ weaverId: "usr_w3", weaverNo: "ZJ26103", orderIds: [o3] }),
        ],
      };
    },
    "admin.commitDouyinCsv": (p) => {
      const refs = (p.refundRows as Array<{ externalOrderId: string }>) ?? [];
      for (const r of refs) committedRefundIds.push(r.externalOrderId);
      return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 };
    },
    "admin.importDouyinLogistics": () => ({ pickupScheduledUpdated: 1 }),
  });

  const transport = makeTransport({
    queryAftersalesByOrderIds: async () => makeCapture("https://fxg.jinritemai.com/ffa/maftersale/aftersale/list", [{
      url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200,
      body: {
        code: 0,
        data: {
          total: 2,
          items: [
            makeAftersaleJson(o1, 6, { after_sale_status_desc: "待商家处理" }),
            makeAftersaleJson(o2, 12, { after_sale_status_desc: "退款成功" }),
          ],
        },
      },
    }]),
    executeOnlinePostGroup: async ({ input }) => {
      submittedWeavers.push(input.weaverId);
      const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递");
      return {
        ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: true,
        capturedTrackingNos: [`YD_${input.weaverNo}`],
        capturedWaybills: input.targetOrderIds.map((oid) => ({ externalOrderId: oid, trackingNo: `YD_${input.weaverNo}` })),
      };
    },
  });

  await withTempDir("wxtz-w2b12-", async (tmpDir) => {
    const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: path.join(tmpDir, "dispatch-wal.json"), waybillRetryDelaysMs: [0] });
    const res = await driver.executeDispatchWave({ mode: "full_auto" });
    assert.deepEqual(committedRefundIds.sort(), [o1, o2]);
    assert.equal(queueFetchCount, 2);
    assert.deepEqual(submittedWeavers, ["usr_w3"]);
    assert.equal(res.dispatchedWeavers, 1);
    assert.equal(res.haltedEarly, undefined);
  });
});

test("W2B-13 (S7-1): parcel anomalyItems & reconcileParcelsAndBills pass parentExternalOrderId and freeze watermark when parcelsNotFound > 0", async (t) => {
  await t.test("parseDoudianParcelCenterJson passes parentExternalOrderId on anomalyItems", () => {
    const parsed = parseDoudianParcelCenterJson({
      code: 0,
      data: {
        list: [makeParcelJson("YT777000111222", [{
          shop_order_id: "6948111111111111001",
          skuOrderInfoList: [{ sku_order_id: "6948111111111111099" }],
        }], { exceptionList: [{ exceptionSubType: "COLLECT_TIMEOUT", exceptionDesc: "揽收超时" }] })],
      },
    });
    assert.equal(parsed.anomalyItems.length, 1);
    assert.equal(parsed.anomalyItems[0]?.externalOrderId, "6948111111111111099");
    assert.equal(parsed.anomalyItems[0]?.parentExternalOrderId, "6948111111111111001");
  });

  await t.test("reconcileParcelsAndBills resolves parentExternalOrderId in cloud, advances parcelWatermarkSec on external notFound, and freezes on CAS conflict", async () => {
    const { db, cloud } = await makeSeededCloud(NOW);
    await cloud.invoke("admin.commitDouyinCsv", {
      orderRows: [{
        externalOrderId: "6948111111111111001", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800,
        province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: "138****8888",
      }],
      refundRows: [], confirmZeroRefundsToday: true, doudianShopId: "D1",
    });
    const idx = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "6948111111111111001"));
    const pkg = idx ? await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId) : null;
    const [weaver] = await db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", doudianAddrSyncState: "synced" });
    assert.ok(pkg && weaver);
    await stepPkgToReadyToShip(db, pkg, NOW, { assignedWeaverId: weaver._id });

    const parcelSec = Math.floor(NOW / 1000) + 3600;
    const driver = new DoudianEgoCdpDriver({
      cloud, doudianShopId: "D1",
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          parcels: {
            code: 0,
            data: {
              list: [makeParcelJson("YT777000111222", [{
                shop_order_id: "6948111111111111001",
                skuOrderInfoList: [{ sku_order_id: "6948111111111111099" }],
              }], { collectTime: parcelSec, signTime: parcelSec + 7200, packageState: 3 })],
            },
          },
          bills: { code: 0, data: { list: [] } },
        }),
      }),
    });

    const rec = await driver.reconcileParcelsAndBills();
    const afterPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    assert.equal(rec.newlyPickedUp, 1);
    assert.equal(rec.parcelsNotFound, 0);
    assert.equal(afterPkg?.status, "signed");

    let savedCursors: { parcelWatermarkSec?: number } = {};
    const notFoundDriver = new DoudianEgoCdpDriver({
      onSyncCursors: (c) => { savedCursors = c; },
      cloud: makeMockCloud({
        "admin.importDouyinLogistics": () => ({ shippedUpdated: 0, signedUpdated: 0, notFoundIds: ["6948999999999999999"] }),
        "admin.reportDoudianAnomalies": () => ({ ticketsCreated: 0 }),
        "admin.reconcileDouyinShippingBills": () => ({ updatedCount: 0, notFoundTrackingNos: [], casConflictTrackingNos: [] }),
      }),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          parcels: { code: 0, data: { list: [makeParcelJson("YT_MISS_1", ["6948999999999999999"])] } },
          bills: { code: 0, data: { list: [] } },
          extra: { newestItemEpochSec: parcelSec },
        }),
      }),
    });
    const recMiss = await notFoundDriver.reconcileParcelsAndBills();
    assert.equal(recMiss.parcelsNotFound, 1);
    assert.equal(savedCursors.parcelWatermarkSec, parcelSec);

    let casCursors: { parcelWatermarkSec?: number } = {};
    const casDriver = new DoudianEgoCdpDriver({
      onSyncCursors: (c) => { casCursors = c; },
      cloud: makeMockCloud({
        "admin.importDouyinLogistics": () => ({ shippedUpdated: 0, signedUpdated: 0, notFoundIds: [], casConflictIds: ["6948999999999999999"] }),
        "admin.reportDoudianAnomalies": () => ({ ticketsCreated: 0 }),
        "admin.reconcileDouyinShippingBills": () => ({ updatedCount: 0, notFoundTrackingNos: [], casConflictTrackingNos: [] }),
      }),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          parcels: { code: 0, data: { list: [makeParcelJson("YT_CAS_1", ["6948999999999999999"])] } },
          bills: { code: 0, data: { list: [] } },
          extra: { newestItemEpochSec: parcelSec },
        }),
      }),
    });
    const recCas = await casDriver.reconcileParcelsAndBills();
    assert.equal(recCas.parcelCasConflictCount, 1);
    assert.equal(casCursors.parcelWatermarkSec, undefined);
  });
});

test("W2B-14 (S7-3): lockStockNum clamps emergency reduction instead of blocking, and channelRouter rethrows ABORTED/RISK_PAUSED/LIVE_DOUDIAN_WRITE_BLOCKED", async (t) => {
  await t.test("clamps 20 -> 2 when lockStockNum=2 and targetStock=0, and records warning in readbackMismatches", async () => {
    const directCalls: Array<{ skuCode: string; targetStock: number }> = [];
    const driver = new DoudianEgoCdpDriver({
      previewPacingMs: 0,
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          goods: { code: 0, data: { list: [{ product_id: "P_LOCK_1", name: "小萨萨", out_product_id: "TZ-SASA-01", stock_num: 20 }] } },
        }),
        async fetchProductSkuPreview(productId) {
          return {
            ok: true, productId,
            body: {
              code: 0,
              data: {
                product_id: productId, req_token: "tok_lock", sku_lock_infos: {},
                spec_prices: [{ id: "SKU_1", code: "TZ-SASA-01", stock_num: 20, step_stock_num: 0, lock_stock_num: 2, sku_type: 0, spec_detail_ids: [1], price: 5800 }],
              },
            },
          };
        },
        async executeDirectStockUpdate(p) {
          directCalls.push({ skuCode: p.skuCode, targetStock: p.targetStock });
          return { ok: true, skuCode: p.skuCode, productId: p.productId, previousStock: p.currentStock, readbackStock: p.targetStock };
        },
      }),
    });

    const res = await driver.syncProductSafeStocks([{ skuCode: "TZ-SASA-01", productId: "P_LOCK_1", targetStock: 0, allowAutoIncrease: false }]);
    assert.deepEqual(directCalls, [{ skuCode: "TZ-SASA-01", targetStock: 2 }]);
    assert.equal(res.updated, 1);
    assert.ok(res.readbackMismatches.length > 0);
  });

  await t.test("skips write and records mismatch when currentStock <= lockStockNum", async () => {
    const directCalls: number[] = [];
    const driver = new DoudianEgoCdpDriver({
      previewPacingMs: 0,
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          goods: { code: 0, data: { list: [{ product_id: "P_LOCK_2", name: "小萨萨", out_product_id: "TZ-SASA-01", stock_num: 2 }] } },
        }),
        async fetchProductSkuPreview(productId) {
          return {
            ok: true, productId,
            body: {
              code: 0,
              data: {
                product_id: productId, req_token: "tok_lock", sku_lock_infos: {},
                spec_prices: [{ id: "SKU_1", code: "TZ-SASA-01", stock_num: 2, step_stock_num: 0, lock_stock_num: 2, sku_type: 0, spec_detail_ids: [1], price: 5800 }],
              },
            },
          };
        },
        async executeDirectStockUpdate(p) {
          directCalls.push(p.targetStock);
          return { ok: true, skuCode: p.skuCode, productId: p.productId, previousStock: p.currentStock, readbackStock: p.targetStock };
        },
      }),
    });
    const res = await driver.syncProductSafeStocks([{ skuCode: "TZ-SASA-01", productId: "P_LOCK_2", targetStock: 0, allowAutoIncrease: false }]);
    assert.deepEqual(directCalls, []);
    assert.equal(res.updated, 0);
    assert.ok(res.readbackMismatches.length > 0);
  });

  await t.test("channelRouter rethrows ABORTED, RISK_PAUSED, and LIVE_DOUDIAN_WRITE_BLOCKED without xlsx fallback", async () => {
    for (const msg of ["ABORTED: 急停已触发", "RISK_PAUSED: 风控熔断中", "LIVE_DOUDIAN_WRITE_BLOCKED: 非线上禁止写抖店"]) {
      assert.equal(shouldRethrowWithoutXlsxFallback(new Error(msg)), true);
      const adapter = new SalesChannelAdapter({
        activeDriver: "ego_cdp",
        egoDriver: makeMockAdapter({
          async syncProductSafeStocks() { throw new Error(msg); },
        }) as never,
      });
      await assert.rejects(() => adapter.syncProductSafeStocks([{ skuCode: "TZ-SASA-01", targetStock: 0 }]), new RegExp(msg.split(":")[0]!));
    }
  });
});

test("W2B-15 (S7-5): fetchCurrentShelfProducts fails closed on HTTP 500, biz error, or empty capture", async () => {
  const driver500 = new DoudianEgoCdpDriver({
    transport: makeTransport({
      async capturePassiveJson(p) {
        return makeCapture(p.pageUrl, [{ url: "https://fxg.jinritemai.com/product/tproduct/list", status: 500, body: { code: 500, msg: "Internal Server Error" } }]);
      },
    }),
  });
  await assert.rejects(() => driver500.syncProductSafeStocks([{ skuCode: "TZ-SASA-01", targetStock: 0 }]), /HTTP 500|商品列表|Fail-Closed/);

  const driverEmpty = new DoudianEgoCdpDriver({
    transport: makeTransport({
      async capturePassiveJson(p) { return makeCapture(p.pageUrl, []); },
    }),
  });
  await assert.rejects(() => driverEmpty.fetchCurrentShelfProducts(), /未捕获到有效的商品列表|Fail-Closed/);
});

test("W2B-16 (S7-7): Order_Canceled negative bill preserved, billCasConflictCount/billsNotFound freeze watermark, hotFolder retries on CAS conflict", async (t) => {
  await t.test("parseDoudianShippingBillJson retains Order_Canceled refund row so net shippingCostFen = 0", async () => {
    const { db } = await makeSeededCloud(NOW);
    const ordId = asOrderId("ord_cancel_1");
    const pkgId = asPackageId("pkg_cancel_1");
    await db.insert(COLLECTIONS.ORDERS, {
      _id: ordId,
      channel: "douyin_online",
      doudianShopId: "D1",
      skuCode: asSkuCode("TZ-SASA-01"),
      qty: 1,
      totalPaidFen: asFen(5800),
      buyerShipFeeFen: asFen(0),
      status: "refunded",
      createdAt: NOW,
      updatedAt: NOW,
    } satisfies OrderDoc);
    await db.insert(COLLECTIONS.ORDER_PACKAGES, {
      _id: pkgId,
      channel: "douyin_online",
      doudianShopId: "D1",
      poolTarget: "live",
      orderIds: [ordId],
      externalOrderIds: [],
      buyerProvince: "浙江省",
      buyerCity: "杭州市",
      itemsSnapshot: [],
      totalMin: 90,
      status: "cancelled_full",
      isReadyStockReuse: false,
      attemptCount: 1,
      reviewMode: "skip",
      dispatchableAt: NOW,
      version: 1,
      updatedAt: NOW,
    } satisfies OrderPackageDoc);
    const ship: ShipmentDoc = {
      _id: shipmentId("pkg_cancel_1"), packageId: pkgId, fulfillMode: "douyin_online",
      trackingNo: asTrackingNo("YT_CANCEL_001"), carrierCode: "yuantong", pickupRetryCount: 0, status: "cancelled", version: 1, updatedAt: NOW,
    };
    assert.equal((await db.insert(COLLECTIONS.SHIPMENTS, ship)).inserted, true);

    const parsed = parseDoudianShippingBillJson({
      code: 0,
      data: {
        list: [
          { id: "B_DEDUCT", logisticsNo: "YT_CANCEL_001", settlementAmount: 400, amountUnit: "fen", settleTime: 1764200100, extendMap: { charge_node: "Order_Created" } },
          { id: "B_REFUND", logisticsNo: "YT_CANCEL_001", settlementAmount: -400, amountUnit: "fen", settleTime: 1764200200, extendMap: { charge_node: "Order_Canceled" } },
        ],
      },
    });
    assert.equal(parsed.bills.length, 2);
    await reconcileDouyinShippingBills(db, { bills: parsed.bills, nowUtcMs: NOW });
    const afterShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
    assert.equal(afterShip?.shippingCostFen ?? 0, 0);
  });

  await t.test("reconcileParcelsAndBills returns billCasConflictCount, advances shippingBillWatermarkSec on external billsNotFound, and freezes on CAS conflict", async () => {
    const billEpoch = Math.floor(NOW / 1000) - 600;
    let savedCursors: { shippingBillWatermarkSec?: number } = {};
    let attempt = 0;
    const driver = new DoudianEgoCdpDriver({
      onSyncCursors: (c) => { savedCursors = c; },
      cloud: makeMockCloud({
        "admin.importDouyinLogistics": () => ({ shippedUpdated: 0, signedUpdated: 0, notFoundIds: [] }),
        "admin.reportDoudianAnomalies": () => ({ ticketsCreated: 0 }),
        "admin.reconcileDouyinShippingBills": () => {
          attempt++;
          if (attempt === 1) return { updatedCount: 0, notFoundTrackingNos: ["YT_UNSYNCED_1"], casConflictTrackingNos: [] };
          return { updatedCount: 0, notFoundTrackingNos: [], casConflictTrackingNos: ["YT_CAS_1", "YT_CAS_2"] };
        },
      }),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          parcels: { code: 0, data: { list: [] } },
          bills: { code: 0, data: { list: [{ id: "B_1", logisticsNo: "YT_UNSYNCED_1", settlementAmount: 420, amountUnit: "fen", settleTime: billEpoch }] } },
          extra: { newestItemEpochSec: billEpoch },
        }),
      }),
    });

    const rec1 = await driver.reconcileParcelsAndBills();
    assert.equal(rec1.billsNotFound, 1);
    assert.equal(rec1.billCasConflictCount, 0);
    assert.equal(savedCursors.shippingBillWatermarkSec, billEpoch);

    savedCursors = {};
    driver.setSyncCursors({});
    const rec2 = await driver.reconcileParcelsAndBills();
    assert.equal(rec2.billsNotFound, 0);
    assert.equal(rec2.billCasConflictCount, 2);
    assert.equal(savedCursors.shippingBillWatermarkSec, undefined);
  });

  await t.test("csvHotFolder does NOT archive or hash-record shipping bill CSV when casConflictTrackingNos is non-empty", async () => {
    await withTempDir("wxtz-w2b-s7-7-hot-", async (hotDir) => {
      const billCsv = "\uFEFF运单号,结算金额(元),结算时间\r\nYT_CAS_999,4.20,2026-11-25 10:00:00\r\n";
      const filePath = path.join(hotDir, "shipping_bills_cas.csv");
      fs.writeFileSync(filePath, billCsv, "utf8");

      let cloudCalled = 0;
      const cloud = makeMockCloud({
        "admin.reconcileDouyinShippingBills": () => {
          cloudCalled++;
          return { updatedCount: 0, notFoundTrackingNos: [], casConflictTrackingNos: ["YT_CAS_999"] };
        },
      });

      const res = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud, doudianShopId: "D1" });
      assert.equal(cloudCalled, 1);
      assert.equal(fs.existsSync(filePath), true);
      assert.equal(Object.keys(res.nextProcessedHashes).length, 0);
      assert.equal(res.ingestedFiles.length, 0);
      assert.ok(res.errors.some((e) => e.includes("shipping_bills_cas.csv")));
    });
  });
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import {
  COLLECTIONS,
  ERROR_CODES,
  HOUR_MS,
  AppError,
  asFen,
  mapDouyinOrderRows,
  mapDouyinShippingBillRows,
  parseCsvText,
  type OrderPackageDoc,
  type ShipmentDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  commitDouyinImport,
  externalOrderIndexId,
  importDouyinLogisticsCsv,
  reconcileDouyinShippingBills,
  shipmentId,
} from "../index.ts";
import { scanAndIngestCsvHotFolder } from "../../../workstation/src/csvHotFolder.ts";
import { DOM_HELPERS_JS } from "../../../workstation/src/ego/inPageSnippets.ts";
import { SHARED_DOUDIAN_RULES_JS } from "../../../workstation/src/ego/sharedRulesSnippet.ts";
import {
  mergeDoudianParcelResponses,
  parseDoudianParcelCenterJson,
  parseDoudianShippingBillJson,
} from "../../../workstation/src/jsonParsers.ts";
import { mkPkg, mkShipment, mkWeaver, putMany, seedCatalog, seedDoc } from "./_helpers.ts";

const T0 = Date.parse("2026-12-14T10:30:00+08:00");

test("PR-05 #11 & #18 (workstation in-page): pickBestCarrier enforces desired tier before allowlist and matchesWeaverAddressOption enforces strict province short-code in sender alias", () => {
  const ctx = vm.createContext({ globalThis: {} });
  ctx.globalThis = ctx;
  vm.runInContext(
    `${SHARED_DOUDIAN_RULES_JS}\n${DOM_HELPERS_JS}\nglobalThis.__pickBestCarrier = pickBestCarrier;\nglobalThis.__matchesWeaverAddressOption = typeof matchesWeaverAddressOption === "function" ? matchesWeaverAddressOption : null;`,
    ctx,
  );
  const pick = ctx.__pickBestCarrier as (
    items: Array<{ code: string; priceFen: number }>,
    inp: Record<string, unknown>,
    fallbackRaw?: boolean,
  ) => { code: string; priceFen: number } | null;

  // Desired carriers reachable but over budget -> MUST return primary (yunda), NEVER scatter to cheap jtexpress/shentong!
  const overBudgetItems = [
    { code: "yunda", priceFen: 820 },
    { code: "zhongtong", priceFen: 780 },
    { code: "jtexpress", priceFen: 420 },
    { code: "shentong", priceFen: 390 },
  ];
  const chosenOver = pick(
    overBudgetItems,
    { primaryCarrier: "yunda", fallbackCarrier: "zhongtong", maxFreightFen: 600, targetOrderIds: ["6965000000000010001"] },
    true,
  );
  assert.equal(chosenOver?.code, "yunda", "must return primary desiredMatched[0] so Gate 4 flags freight_over_limit instead of scattering");

  // Only when BOTH primary & fallback are absent/blocked (desiredMatched.length === 0) may allowlist be picked
  const onlyAllowlist = [
    { code: "jtexpress", priceFen: 450 },
    { code: "yuantong", priceFen: 520 },
    { code: "shunfeng", priceFen: 350 },
  ];
  const chosenFallback = pick(
    onlyAllowlist,
    { primaryCarrier: "yunda", fallbackCarrier: "zhongtong", maxFreightFen: 600, targetOrderIds: ["6965000000000010001"] },
    true,
  );
  assert.equal(chosenFallback?.code, "jtexpress", "when primary & fallback are unreachable, pick cheapest in-budget allowlist carrier (never shunfeng)");

  const matchAddr = ctx.__matchesWeaverAddressOption as ((opt: string, weaverNo: string) => boolean) | null;
  assert.equal(typeof matchAddr, "function", "DOM_HELPERS_JS must expose matchesWeaverAddressOption");
  assert.equal(matchAddr!("DY10001-ZJ26101-林姨 138****0001 浙江省杭州市西湖区", "ZJ26101"), true);
  assert.equal(matchAddr!("默认仓 138****0001 浙江省杭州市西湖区ZJ26101号", "ZJ26101"), false);
  assert.equal(matchAddr!("DY10001-林姨 138****0001 浙江省杭州市", "DY10001"), false);
});

test("PR-05 #36: parseDoudianParcelCenterJson NEVER fabricates signedAtMs from updateTime/deliveryTime when signTime is 0 or missing", () => {
  const collectSec = Math.floor(Date.parse("2026-12-10T10:00:00+08:00") / 1000);
  const updateSec = Math.floor(Date.parse("2026-12-11T15:00:00+08:00") / 1000);
  const deliverySec = Math.floor(Date.parse("2026-12-10T08:00:00+08:00") / 1000);
  const realSignSec = Math.floor(Date.parse("2026-12-12T18:30:00+08:00") / 1000);

  const parsed = parseDoudianParcelCenterJson({
    data: {
      list: [
        {
          trackNo: "YD_NO_SIGN_1",
          express: "yunda",
          packageState: 3,
          packageStateDesc: "已签收",
          collectTime: collectSec,
          signTime: 0,
          updateTime: updateSec,
          deliveryTime: deliverySec,
          orderList: [{ shopOrderId: "6965000000000020001" }],
        },
        {
          trackNo: "YD_NO_SIGN_2",
          express: "yunda",
          packageState: 4,
          collectTime: collectSec,
          updateTime: updateSec,
          deliveryTime: deliverySec,
          orderList: [{ shopOrderId: "6965000000000020002" }],
        },
        {
          trackNo: "YD_REAL_SIGN_3",
          express: "zhongtong",
          packageState: 3,
          collectTime: collectSec,
          signTime: realSignSec,
          updateTime: updateSec,
          orderList: [{ shopOrderId: "6965000000000020003" }],
        },
      ],
    },
  });

  assert.equal(parsed.logisticsRows.length, 3);
  assert.equal(parsed.logisticsRows[0]!.signedAtMs, undefined, "signTime=0 with packageState=3 must NOT fabricate signedAtMs from updateTime/deliveryTime");
  assert.equal(parsed.logisticsRows[1]!.signedAtMs, undefined, "missing signTime with packageState=4 must NOT fabricate signedAtMs from updateTime/deliveryTime");
  assert.equal(parsed.logisticsRows[2]!.signedAtMs, realSignSec * 1000, "real signTime must still be preserved");
  assert.equal(parsed.signedCount, 1);
  assert.equal(parsed.pickedUpCount, 2);

  const merged = mergeDoudianParcelResponses([{ url: "/parcel", body: { data: { list: [{ trackNo: "YD_NO_SIGN_1", express: "yunda", packageState: 3, collectTime: collectSec, signTime: 0, updateTime: updateSec, orderList: [{ shopOrderId: "6965000000000020001" }] }] } } }]);
  assert.equal(merged.logisticsRows[0]!.signedAtMs, undefined);
  assert.equal(merged.signedCount, 0);
});

test("PR-05 #36: logisticsSync second-line guard blocks voided T1 from overwriting active T2 or falsely signing in_transit T2", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_36", { weaverNo: "ZJ26136", pool: "live", doudianAddrSyncState: "synced" }));

  const extId = "6965000000000030001";
  const pkg = mkPkg("pkg_36_active_t2", {
    channel: "douyin_online",
    status: "shipped",
    assignedWeaverId: "usr_w_36",
    externalOrderIds: [extId],
    shippedAt: T0 - HOUR_MS,
  });
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, pkg],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", extId), orderId: "ord_36_1", packageId: pkg._id, createdAt: T0 }],
    [
      COLLECTIONS.SHIPMENTS,
      mkShipment(pkg._id, {
        fulfillMode: "douyin_online",
        status: "in_transit",
        trackingNo: "T2_ACTIVE_36",
        carrierCode: "zhongtong",
        pickedUpAt: T0 - HOUR_MS,
        voidedTrackingNos: ["T1_VOIDED_36"],
      }),
    ],
  ]);

  // Even if stale voided T1 arrives with signedAtMs / pickedUpAtMs, it MUST NOT overwrite active T2 or advance pkg to signed!
  const res = await importDouyinLogisticsCsv(db, {
    rows: [
      {
        externalOrderId: extId,
        trackingNo: "T1_VOIDED_36",
        carrierCode: "yunda",
        pickedUpAtMs: T0 - 2 * HOUR_MS,
        signedAtMs: T0 - 1000,
      },
    ],
    nowUtcMs: T0,
  });
  assert.equal(res.signedUpdated, 0);
  const afterPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  const afterShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
  assert.equal(afterPkg?.status, "shipped", "voided T1 must never advance active T2 shipment to signed");
  assert.equal(afterShip?.trackingNo, "T2_ACTIVE_36", "voided T1 must never overwrite active T2 trackingNo");
  assert.deepEqual(afterShip?.voidedTrackingNos, ["T1_VOIDED_36"]);

  // Also test ready_to_ship + pickup_scheduled: voided T1 without pickedUpAtMs (even with signedAtMs) is skipped,
  // while genuine pickedUpAtMs on T1 adopts T1 cleanly without split-brain (trackingNo stays consistent with status).
  const extReady = "6965000000000030002";
  const pkgReady = mkPkg("pkg_36_ready_t2", {
    channel: "douyin_online",
    status: "ready_to_ship",
    assignedWeaverId: "usr_w_36",
    externalOrderIds: [extReady],
  });
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, pkgReady],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", extReady), orderId: "ord_36_2", packageId: pkgReady._id, createdAt: T0 }],
    [
      COLLECTIONS.SHIPMENTS,
      mkShipment(pkgReady._id, {
        fulfillMode: "douyin_online",
        status: "pickup_scheduled",
        trackingNo: "T2_SCHED_36",
        carrierCode: "zhongtong",
        voidedTrackingNos: ["T1_SCHED_VOID"],
      }),
    ],
  ]);
  await importDouyinLogisticsCsv(db, {
    rows: [{ externalOrderId: extReady, trackingNo: "T1_SCHED_VOID", carrierCode: "yunda", signedAtMs: T0 - 1000 }],
    nowUtcMs: T0,
  });
  const afterNoPickPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgReady._id);
  const afterNoPickShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgReady._id));
  assert.equal(afterNoPickPkg?.status, "ready_to_ship");
  assert.equal(afterNoPickShip?.trackingNo, "T2_SCHED_36");

  const realPickRes = await importDouyinLogisticsCsv(db, {
    rows: [{ externalOrderId: extReady, trackingNo: "T1_SCHED_VOID", carrierCode: "yunda", pickedUpAtMs: T0 - 500 }],
    nowUtcMs: T0,
  });
  assert.equal(realPickRes.shippedUpdated, 1);
  const afterRealPickShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgReady._id));
  assert.equal(afterRealPickShip?.status, "in_transit");
  assert.equal(afterRealPickShip?.trackingNo, "T1_SCHED_VOID", "real pickup on T1 before T2 pickup adopts T1 cleanly without split-brain");
  assert.equal(afterRealPickShip?.carrierCode, "yunda");
  assert.ok(afterRealPickShip?.voidedTrackingNos?.includes("T2_SCHED_36"));
});

test("PR-05 #7: multi-parent order CSV with 1 empty-skuCode child commits healthy parents and isolates poisoned parent (cloud + hot folder)", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });

  const orderCsv = [
    "主订单编号,子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
    "6965000000000040100,6965000000000040101,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001",
    "6965000000000040100,6965000000000040102,,1,58.00,浙江省,杭州市,林*,138****0001",
    "6965000000000040200,6965000000000040201,TZ-SASA-01,1,58.00,江苏省,苏州市,周*,139****0002",
  ].join("\r\n");

  const mapped = mapDouyinOrderRows(parseCsvText(orderCsv));
  assert.deepEqual(mapped.errors, []);
  const commitRes = await commitDouyinImport(db, {
    orderRows: mapped.rows,
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0,
  });
  assert.equal(commitRes.createdPackages, 1, "healthy parent 40200 must commit");
  const skippedIds = (commitRes.skippedOrderErrors ?? []).map((e) => e.externalOrderId).sort();
  assert.deepEqual(skippedIds, ["6965000000000040101", "6965000000000040102"], "poisoned parent 40100 must be isolated atomically as whole parent");

  // Also verify csvHotFolder does NOT quarantine the whole CSV when 1 child has empty skuCode
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pr05-hot-"));
  try {
    const dbHot = new InMemoryDb();
    await seedCatalog(dbHot, { now: T0 });
    fs.writeFileSync(path.join(tmpDir, "aftersales.csv"), "\uFEFF子订单编号,售后状态,售后原因\r\n6965000000000049999,已撤销,取消\r\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "orders.csv"), `\uFEFF${orderCsv}\r\n`, "utf8");

    const scanRes = await scanAndIngestCsvHotFolder({
      hotFolderDir: tmpDir,
      nowFn: () => T0,
      cloud: {
        invoke: (async (action: string, payload?: unknown) => {
          if (action === "admin.commitDouyinCsv") {
            const p = payload as Parameters<typeof commitDouyinImport>[1];
            return commitDouyinImport(dbHot, { ...p, dispatchableAtMs: T0 + 2 * HOUR_MS, nowUtcMs: T0 });
          }
          return {};
        }) as unknown as NonNullable<Parameters<typeof scanAndIngestCsvHotFolder>[0]["cloud"]>["invoke"],
      },
    });
    assert.equal(scanRes.quarantinedFiles?.length ?? 0, 0, `orders.csv must NOT be quarantined; got ${JSON.stringify(scanRes.quarantinedFiles)}`);
    assert.equal(scanRes.committedOrders, 1, "healthy parent order must commit through hot folder");
    assert.equal(scanRes.skippedOrderErrors?.length, 2, "both children of poisoned parent must be reported as skipped");
    assert.equal(scanRes.retryableRemainderFiles?.length, 1, "poisoned parent must be preserved in retryable remainder CSV");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PR-05 #38: reconcileDouyinShippingBills and parseDoudianShippingBillJson fail closed when bill ID and valid timestamp are both missing", async () => {
  const db = new InMemoryDb();
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_38_bill", { channel: "douyin_online", status: "shipped" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_38_bill", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT_38_001" })],
  ]);

  // Valid CSV with 动账时间 + 费用名称 reconciles cleanly
  const validCsv = mapDouyinShippingBillRows(parseCsvText([
    "运单号,费用名称,结算金额(元),动账时间",
    "YT_38_001,基础运费,3.50,2026-12-10 10:00:00",
    "YT_38_001,超重费,1.00,2026-12-11 10:00:00",
    "YT_38_001,超重费,1.00,2026-12-12 10:00:00",
  ].join("\r\n")));
  assert.deepEqual(validCsv.errors, []);
  const okRes = await reconcileDouyinShippingBills(db, { bills: validCsv.bills, nowUtcMs: T0 });
  assert.equal(okRes.updatedCount, 1);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_38_bill")))?.shippingCostFen, 550);

  // Reject missing billKey (no serial ID and no timestamp)
  await assert.rejects(
    () => reconcileDouyinShippingBills(db, { bills: [{ trackingNo: "YT_38_001", totalCostFen: asFen(100) }], nowUtcMs: T0 + 1000 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );

  // Reject 4-segment pipe billKey with empty time string (cross-day collision hazard)
  await assert.rejects(
    () =>
      reconcileDouyinShippingBills(db, {
        bills: [{ trackingNo: "YT_38_001", totalCostFen: asFen(100), billKey: "csv:YT_38_001|超重费||100#1" }],
        nowUtcMs: T0 + 2000,
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );

  // Reject 4-segment pipe billKey with unparseable time string
  await assert.rejects(
    () =>
      reconcileDouyinShippingBills(db, {
        bills: [{ trackingNo: "YT_38_001", totalCostFen: asFen(100), billKey: "YT_38_001|超重费|100|invalid_ts" }],
        nowUtcMs: T0 + 3000,
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );

  // parseDoudianShippingBillJson must also fail closed when both id/billId and valid billing timestamp are absent
  const jsonNoIdNoTime = parseDoudianShippingBillJson({
    data: {
      list: [
        { logisticsNo: "YT_38_001", feeName: "超重费", settlementAmount: 100, amountUnit: "fen" },
      ],
    },
  });
  assert.equal(jsonNoIdNoTime.bills.length, 0);
  assert.ok(jsonNoIdNoTime.errors.length > 0, "JSON bill without id and without valid timestamp must fail closed");
});

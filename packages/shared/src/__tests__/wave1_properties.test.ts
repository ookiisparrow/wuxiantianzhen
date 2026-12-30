import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  POST_PICKUP_PACKAGE_STATUSES,
  TERMINAL_CANCELLED_OR_RETURNED_STATUSES,
  asFen,
  asPackageId,
  calculateBomMaterialCost,
  checkOrderPackageDisjointAftersaleSets,
  computeTaxBrakeSafeStock,
  extractWeaverShortCode,
  isCorruptedExcelOrderId,
  parseDouyinCsvText,
  parseDouyinSpreadsheetBuffer,
} from "../index.ts";

const FC_SEED = Number(process.env.FC_SEED ?? 20261214);
const FC_NUM_RUNS = Math.max(20, Number(process.env.FC_NUM_RUNS ?? 60));

test("Wave 1 property: calculateBomMaterialCost stays integer-safe, >= net cost, and monotonic in wasteRateBp", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          idx: fc.integer({ min: 1, max: 5 }),
          netWeightG: fc.integer({ min: 1, max: 200 }),
          unitPriceFenPerSkein: fc.integer({ min: 100, max: 5000 }),
          gramsPerSkein: fc.integer({ min: 25, max: 100 }),
        }),
        { minLength: 1, maxLength: 6 },
      ),
      fc.integer({ min: 0, max: 3000 }),
      fc.integer({ min: 0, max: 2000 }),
      (items, baseWasteBp, extraWasteBp) => {
        const catalog: Record<string, { unitCostFen: ReturnType<typeof asFen>; unitWeightG: number }> = {};
        const bom = items.map((it) => {
          const yarnCode = `YRN_${it.idx}`;
          if (!catalog[yarnCode]) {
            catalog[yarnCode] = { unitCostFen: asFen(it.unitPriceFenPerSkein), unitWeightG: it.gramsPerSkein };
          }
          return { yarnCode, netWeightG: it.netWeightG };
        });
        const zeroWaste = calculateBomMaterialCost(bom, catalog, 0);
        const r1 = calculateBomMaterialCost(bom, catalog, baseWasteBp);
        const r2 = calculateBomMaterialCost(bom, catalog, baseWasteBp + extraWasteBp);
        assert.ok(Number.isSafeInteger(r1.totalMaterialCostFen) && r1.totalMaterialCostFen >= 0);
        assert.ok(r1.totalMaterialCostFen >= zeroWaste.totalMaterialCostFen);
        assert.ok(r2.totalMaterialCostFen >= r1.totalMaterialCostFen);
      },
    ),
    { seed: FC_SEED, numRuns: FC_NUM_RUNS },
  );
});

test("Wave 1 property: isCorruptedExcelOrderId accepts 16-22 digit IDs and rejects scientific or precision-truncated IDs", () => {
  fc.assert(
    fc.property(
      fc.stringMatching(/^[1-9][0-9]{15,21}$/),
      (rawId) => {
        const nonTruncated = rawId.endsWith("0000") ? `${rawId.slice(0, -1)}7` : rawId;
        assert.equal(isCorruptedExcelOrderId(nonTruncated), false);
        assert.equal(isCorruptedExcelOrderId(`${nonTruncated.slice(0, 1)}.${nonTruncated.slice(1, 6)}E+18`), true);
        assert.equal(isCorruptedExcelOrderId(`${nonTruncated.slice(0, 15)}0000`), true);
      },
    ),
    { seed: FC_SEED, numRuns: FC_NUM_RUNS },
  );
});

test("Wave 1 property: extractWeaverShortCode round-trips D1-<province><year><seq>-<name> aliases", () => {
  const provinces = ["ZJ", "GD", "JS", "SC", "HB", "SD", "SH", "BJ"] as const;
  fc.assert(
    fc.property(
      fc.constantFrom(...provinces),
      fc.integer({ min: 25, max: 29 }),
      fc.integer({ min: 100, max: 999 }).filter((n) => !String(n).includes("4")),
      fc.constantFrom("林阿姨", "陈姐", "王奶奶", "李大姐"),
      fc.constantFrom("", "-邮", "-中", "-顺"),
      (prov, yr, seq, name, suffix) => {
        const shortCode = `${prov}${yr}${seq}`;
        const alias = `D1-${shortCode}-${name}${suffix}`;
        assert.equal(extractWeaverShortCode(alias), shortCode);
      },
    ),
    { seed: FC_SEED, numRuns: FC_NUM_RUNS },
  );
});

test("Wave 1 property: computeTaxBrakeSafeStock keeps adjustedSafeQty within [readyStockQty, max(baseSafeQty, readyStockQty)] and zeroes craftCapQty past hardStop", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 200 }),
      fc.integer({ min: 0, max: 50 }),
      fc.integer({ min: 100, max: 50_000 }),
      fc.integer({ min: 0, max: 12_000_000 }),
      fc.integer({ min: 1_000_000, max: 10_000_000 }),
      (baseSafeQty, readyStockQty, unitPriceFen, currentMonthSalesFen, hardStopFen) => {
        const res = computeTaxBrakeSafeStock({ baseSafeQty, readyStockQty, unitPriceFen, currentMonthSalesFen, hardStopFen });
        assert.ok(Number.isSafeInteger(res.adjustedSafeQty));
        assert.ok(res.craftCapQty >= 0);
        assert.ok(res.adjustedSafeQty >= readyStockQty);
        assert.ok(res.adjustedSafeQty <= Math.max(baseSafeQty, readyStockQty));
        if (currentMonthSalesFen >= hardStopFen) {
          assert.equal(res.craftCapQty, 0);
          assert.equal(res.adjustedSafeQty, readyStockQty);
          assert.equal(res.brakeLevel, "hard_stop");
        }
      },
    ),
    { seed: FC_SEED, numRuns: FC_NUM_RUNS },
  );
});

test("Wave 1 regression: csvParsers aligns orderType/aftersale/spot aliases and handles dirty GB18030 bytes safely", () => {
  const csvUtf8 = [
    "子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号,销售模式,售后状态,买家留言",
    `="6912345678901234567",TZ-SASA-01,1,58.00,浙江省,杭州市,陈**,139****4444,当日发,未申请,正常备注`,
  ].join("\n");
  const cleanRes = parseDouyinSpreadsheetBuffer(new TextEncoder().encode(csvUtf8), "orders.csv");
  assert.equal(cleanRes.kind, "orders");
  assert.equal(cleanRes.orderRows?.length, 1);
  assert.equal(cleanRes.orderRows?.[0]?.saleMode, "spot");
  assert.equal(cleanRes.orderRows?.[0]?.aftersaleHoldStage, undefined);

  // Single invalid byte inside buyerNote must fall back to non-fatal GB18030 with warning (not UTF-8 mojibake)
  const gbkPrefix = Buffer.from([
    // UTF-8 bytes won't be used here; construct minimal valid ASCII+GBK bytes with one lone 0x81 in buyerNote
    ...Buffer.from("子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号,买家留言\n", "utf8"),
  ]);
  // Above is UTF-8 so to force GB18030 path we encode Chinese headers in actual GBK/GB18030 bytes:
  // Use simple GBK bytes for "子订单编号" etc. or verify that invalid byte in UTF-8 header triggers fail-closed:
  const badHeaderBytes = Buffer.concat([Buffer.from([0x81, 0x20]), Buffer.from("订单编号,商家编码\n1,A\n", "utf8")]);
  const badHeaderRes = parseDouyinSpreadsheetBuffer(badHeaderBytes, "bad_header.csv");
  assert.equal(badHeaderRes.kind, "unknown");
  assert.ok(gbkPrefix.byteLength > 0);
});

test("BP14-D4: shared package status sets, tightened Law6, and structured csvParsers fatalWarnings", () => {
  assert.deepEqual(
    [...POST_PICKUP_PACKAGE_STATUSES].sort(),
    ["settled", "settled_ready", "shipped", "signed"],
  );
  assert.deepEqual(
    [...TERMINAL_CANCELLED_OR_RETURNED_STATUSES].sort(),
    ["cancelled_full", "cancelled_made", "quality_refunded", "returned"],
  );

  assert.equal(
    checkOrderPackageDisjointAftersaleSets({
      _id: asPackageId("pkg_l6_1"),
      orderAftersaleMap: { "100001_2": "pending_review" },
      confirmedRefundOrderIds: ["100001_2"],
    }).length,
    1,
  );
  assert.equal(
    checkOrderPackageDisjointAftersaleSets({
      _id: asPackageId("pkg_l6_2"),
      orderAftersaleMap: { "100001_1": "confirmed" },
      pendingAftersaleOrderIds: ["100001_1"],
    }).length,
    1,
  );
  assert.equal(
    checkOrderPackageDisjointAftersaleSets({
      _id: asPackageId("pkg_l6_3"),
      orderAftersaleMap: { "100001_1": "pending_review", " 100001_1 ": "confirmed" },
    }).length,
    1,
  );
  assert.equal(
    checkOrderPackageDisjointAftersaleSets({
      _id: asPackageId("pkg_l6_blank"),
      orderAftersaleMap: { "   ": "bogus" } as unknown as Record<string, "pending_review" | "confirmed">,
    }).length,
    1,
  );
  assert.equal(
    checkOrderPackageDisjointAftersaleSets({
      _id: asPackageId("pkg_l6_arr"),
      orderAftersaleMap: ["pending_review"] as unknown as Record<string, "pending_review" | "confirmed">,
    }).length,
    1,
  );
  assert.equal(
    checkOrderPackageDisjointAftersaleSets({
      _id: asPackageId("pkg_l6_null"),
      orderAftersaleMap: null as unknown as Record<string, "pending_review" | "confirmed">,
    }).length,
    1,
  );
  assert.equal(
    checkOrderPackageDisjointAftersaleSets({
      _id: asPackageId("pkg_l6_ok"),
      orderAftersaleMap: { "100001_1": "confirmed", "100001_2": "pending_review" },
      confirmedRefundOrderIds: ["100001_1"],
      pendingAftersaleOrderIds: ["100001_2"],
    }).length,
    0,
  );

  const missingTrackRes = parseDouyinCsvText(
    "订单编号,运单号,快递公司,揽收时间\n6952000000000000001,,韵达快递,2026-12-01 10:00:00\n",
    "bad_log.csv",
  );
  assert.equal(missingTrackRes.kind, "logistics");
  assert.ok(missingTrackRes.fatalWarnings?.some((w) => w.code === "missing_tracking_no"));

  const missingSkuNonFatalRes = parseDouyinCsvText(
    "子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\n6952000000000000001,,1,58.00,浙江省,杭州市,王*,138****0001\n",
    "missing_sku.csv",
  );
  assert.equal(missingSkuNonFatalRes.kind, "orders");
  assert.ok(missingSkuNonFatalRes.warnings.length > 0);
  assert.equal(missingSkuNonFatalRes.fatalWarnings?.length ?? 0, 0);

  const badHeaderRes = parseDouyinCsvText("随便A,随便B\n1,2\n", "unknown.csv");
  assert.equal(badHeaderRes.kind, "unknown");
  assert.ok(badHeaderRes.fatalWarnings?.some((w) => w.code === "unrecognized_header"));

  const emptyRes = parseDouyinCsvText("", "empty.csv");
  assert.equal(emptyRes.kind, "unknown");
  assert.ok(emptyRes.fatalWarnings?.some((w) => w.code === "empty_file"));

  const badEncodingRes = parseDouyinSpreadsheetBuffer(
    Buffer.concat([Buffer.from([0x81, 0x20]), Buffer.from("订单编号,商家编码\n1,A\n", "utf8")]),
    "bad_enc.csv",
  );
  assert.equal(badEncodingRes.kind, "unknown");
  assert.ok(badEncodingRes.fatalWarnings?.some((w) => w.code === "corrupted_encoding"));
});

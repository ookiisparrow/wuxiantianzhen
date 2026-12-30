import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { VALID_PROVINCE_SHORT_CODES } from "@wxtz/shared";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import { commitDouyinBatchToCloud } from "../domainHelpers.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { DOM_HELPERS_JS } from "../ego/inPageSnippets.ts";
import { SHARED_DOUDIAN_RULES_JS } from "../ego/sharedRulesSnippet.ts";
import { parseDoudianOrderSearchListJson } from "../jsonParsers.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { makeMockCloud, makeOkCap, makeTransport, withTempDir } from "./_helpers.ts";

test("Wave 3 [M1-01]: missing SKU isolates whole parent order, admits healthy orders, and preserves making_refund_alert", async () => {
  // 1) Parser isolates the ENTIRE multi-item parent if any active item lacks skuCode (anti-P0-2 #1)
  const parsed = parseDoudianOrderSearchListJson({
    code: 0,
    total: 2,
    data: [
      {
        shop_order_id: "6962000000000000100",
        order_status: 2,
        pay_amount: 11600,
        product_item: [
          { item_order_id: "6962000000000000101", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
          { item_order_id: "6962000000000000102", product_name: "无编码手工赠品", combo_num: 1, pay_amount: 5800 },
        ],
      },
      {
        shop_order_id: "6962000000000000200",
        order_status: 2,
        pay_amount: 5800,
        product_item: [
          { item_order_id: "6962000000000000201", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
        ],
      },
    ],
  });
  assert.equal(parsed.skippedMissingSkuCount, 1);
  assert.deepEqual(parsed.rows.map((r) => r.externalOrderId), ["6962000000000000201"], "sibling of missing-SKU parent must NOT leak into rows");

  // 2) Full pullOrdersAndAftersales + autopilotEngine: commits healthy order + refund, raises BOTH making_refund_alert and poison_order_isolated
  const committedOrders: string[] = [];
  const committedRefunds: string[] = [];
  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { shipPolicy: "single" } }),
    "admin.batchLookupOrderFulfillmentCards": (p) => {
      const ids = (p.externalOrderIds as string[]) ?? [];
      const cards: Record<string, unknown> = {};
      for (const id of ids) {
        cards[id] = id === "6962000000000000999"
          ? { found: true, externalOrderId: id, packageId: "pkg_making_999", packageStatus: "making", isMakingOrPast: true, weaverNo: "ZJ26101" }
          : { found: false, externalOrderId: id };
      }
      return { cards };
    },
    "admin.commitDouyinCsv": (p) => {
      for (const r of (p.orderRows as Array<{ externalOrderId: string }>) ?? []) committedOrders.push(r.externalOrderId);
      for (const r of (p.refundRows as Array<{ externalOrderId: string }>) ?? []) committedRefunds.push(r.externalOrderId);
      return { createdPackages: ((p.orderRows as unknown[]) ?? []).length, mergedOrders: 0, cancelledPreMake: 0 };
    },
  });
  const egoDriver = new DoudianEgoCdpDriver({
    cloud,
    transport: makeTransport({
      capturePassiveJson: async (p) => {
        if (p.directFetchKind === "orderList") {
          return makeOkCap("https://fxg.jinritemai.com/api/order/searchlist", {
            code: 0,
            total: 2,
            data: [
              { shop_order_id: "6962000000000000100", order_status: 2, pay_amount: 11600, product_item: [
                { item_order_id: "6962000000000000101", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
                { item_order_id: "6962000000000000102", product_name: "无编码手工赠品", combo_num: 1, pay_amount: 5800 },
              ] },
              { shop_order_id: "6962000000000000200", order_status: 2, pay_amount: 5800, product_item: [
                { item_order_id: "6962000000000000201", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
              ] },
            ],
          });
        }
        return makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", {
          code: 0,
          data: {
            total: 1,
            items: [{
              order_info: { shop_order_id: "6962000000000000999", sku_order_id: "6962000000000000999" },
              after_sale_info: { after_sale_status: 6, after_sale_status_desc: "待商家处理", reason_text: "不想要了" },
            }],
          },
        });
      },
    }),
  });
  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver,
    cloud,
    deferAutostart: true,
    initialConfig: { autopilotEnabled: false, enableFrontierPush: false, enableAutoStockCruise: false },
  });
  try {
    const { orders } = await engine.runOrdersAndStockCruise({ pullOnly: true, forceFull: true });
    assert.deepEqual(committedOrders, ["6962000000000000201"]);
    assert.deepEqual(committedRefunds, ["6962000000000000999"]);
    assert.deepEqual(orders.highRiskMakingRefunds, ["6962000000000000999"]);
    const exceptions = engine.getSnapshot().exceptions;
    assert.ok(exceptions.some((e) => e.kind === "making_refund_alert" && e.externalOrderId === "6962000000000000999"), "making_refund_alert must NOT be swallowed by poison order");
    assert.ok(exceptions.some((e) => e.title.includes("缺商家编码")), "isolated poison order must emit critical exception card");
  } finally {
    engine.dispose();
  }
});

test("Wave 3 [M1-02 & M1-03]: csvHotFolder quarantines corrupt files without poisoning next scan, preserves making_refund_alert, and does not overwrite duplicate externalOrderId rows", async () => {
  await withTempDir("wxtz-wave3-hf-", async (dir) => {
    const badFile = path.join(dir, "corrupt_unknown.csv");
    fs.writeFileSync(badFile, "\uFEFF随便列A,随便列B\r\n1,2\r\n", "utf8");
    const ordersFile = path.join(dir, "orders_dup.csv");
    fs.writeFileSync(
      ordersFile,
      [
        "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
        "6962000000000000501,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****5001",
        "6962000000000000501,TZ-PAPA-01,1,68.00,浙江省,杭州市,林*,138****5001",
      ].join("\r\n"),
      "utf8",
    );
    const refundsFile = path.join(dir, "aftersales_ok.csv");
    fs.writeFileSync(refundsFile, "\uFEFF子订单编号,售后状态,售后原因\r\n6962000000000000888,待商家处理,退单\r\n", "utf8");

    const seenOrderRows: Array<{ externalOrderId: string; skuCode: string }> = [];
    const cloud = makeMockCloud({
      "admin.commitDouyinCsv": (p) => {
        for (const r of (p.orderRows as Array<{ externalOrderId: string; skuCode: string }>) ?? []) seenOrderRows.push(r);
        return { createdPackages: ((p.orderRows as unknown[]) ?? []).length, mergedOrders: 0, cancelledPreMake: 0 };
      },
    });

    const scan1 = await scanAndIngestCsvHotFolder({ hotFolderDir: dir, cloud, archiveProcessed: true });
    assert.equal(fs.existsSync(badFile), false, "corrupt file must be moved out of root hotFolderDir");
    const qFiles = (scan1 as { quarantinedFiles?: Array<{ fileName: string; targetPath: string }> }).quarantinedFiles ?? [];
    assert.equal(qFiles.length, 1);
    assert.ok(fs.existsSync(qFiles[0]!.targetPath), "corrupt file must be preserved inside quarantine/");
    assert.equal(seenOrderRows.length, 2, "M1-03: two distinct SKU rows sharing externalOrderId must NOT overwrite each other");
    assert.deepEqual(seenOrderRows.map((r) => r.skuCode), ["TZ-SASA-01", "TZ-PAPA-01"]);

    // Second scan on root dir must be completely clean (not poisoned by the previous bad file)
    const scan2 = await scanAndIngestCsvHotFolder({ hotFolderDir: dir, cloud, processedHashes: scan1.nextProcessedHashes, archiveProcessed: true });
    assert.deepEqual(scan2.errors, []);
  });
});

test("Wave 3 [M1-04 / M2-06]: commitDouyinBatchToCloud propagates skipCoolingOff across ALL order chunks independently of autoDispatchNow", async () => {
  const payloads: Array<Record<string, unknown>> = [];
  const cloud = {
    invoke: async (_action: string, payload?: Record<string, unknown>) => {
      payloads.push(payload ?? {});
      return { createdPackages: 1, mergedOrders: 0, cancelledPreMake: 0 };
    },
  };
  await commitDouyinBatchToCloud({
    cloud,
    orderRows: [
      { externalOrderId: "6962000000000000701", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0701" },
      { externalOrderId: "6962000000000000702", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0702" },
      { externalOrderId: "6962000000000000703", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0703" },
    ],
    refundRows: [],
    chunkSize: 2,
    autoDispatchNow: true,
    skipCoolingOff: true,
  });
  assert.equal(payloads.length, 2);
  assert.equal(payloads[0]!.autoDispatchNow, false);
  assert.equal(payloads[1]!.autoDispatchNow, true);
  assert.equal(payloads[0]!.skipCoolingOff, true, "skipCoolingOff must be applied consistently to chunk 0");
  assert.equal(payloads[1]!.skipCoolingOff, true, "skipCoolingOff must be applied consistently to chunk 1");
});

test("BP14-D4: csvHotFolder uses structured fatalWarnings (no FATAL_WARN_RE) and domHelpers reads VALID_PROVINCE_SHORT_CODES from app.rules.v1", async () => {
  const hotFolderSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../csvHotFolder.ts"), "utf8");
  assert.equal(/\bFATAL_WARN_RE\b/.test(hotFolderSrc), false, "csvHotFolder.ts must not couple to Chinese warning regex FATAL_WARN_RE");

  await withTempDir("wxtz-d4-hf-", async (dir) => {
    const badBillFile = path.join(dir, "bad_bill.csv");
    fs.writeFileSync(badBillFile, "运单号,结算金额(元),账单编号\n,3.50,BILL_1\n", "utf8");
    const cloud = makeMockCloud({});
    const res = await scanAndIngestCsvHotFolder({ hotFolderDir: dir, cloud, archiveProcessed: true });
    assert.equal(res.quarantinedFiles?.length, 1);
    assert.equal(fs.existsSync(badBillFile), false);
    assert.equal(res.committedBills, 0);
  });

  const rk = Symbol.for("app.rules.v1");
  const ctxObj: Record<PropertyKey, unknown> = {
    document: { querySelector: () => null, querySelectorAll: () => [] },
    window: {},
    location: { href: "https://fxg.jinritemai.com/ffa/morder/order/list" },
    setTimeout,
  };
  ctxObj.globalThis = ctxObj;
  const ctx = vm.createContext(ctxObj);
  vm.runInContext(
    `${SHARED_DOUDIAN_RULES_JS}\n${DOM_HELPERS_JS}\nglobalThis.__extract = extractWeaverShortCode;`,
    ctx,
  );
  const installed = ctxObj[rk] as { VALID_PROVINCE_SHORT_CODES?: ReadonlySet<string> };
  assert.equal(vm.runInContext(`globalThis[Symbol.for("app.rules.v1")].VALID_PROVINCE_SHORT_CODES instanceof Set`, ctx), true, "app.rules.v1 must expose VALID_PROVINCE_SHORT_CODES Set");
  assert.deepEqual([...(installed.VALID_PROVINCE_SHORT_CODES ?? [])].sort(), [...VALID_PROVINCE_SHORT_CODES].sort());
  const extract = ctxObj.__extract as (text: string) => string | undefined;
  assert.equal(extract("D1-ZJ26101-林阿姨"), "ZJ26101");
  assert.equal(extract("D1-XX26101-林阿姨"), undefined);

  const missingCtxObj: Record<PropertyKey, unknown> = {
    document: { querySelector: () => null, querySelectorAll: () => [] },
    window: {},
    location: { href: "https://fxg.jinritemai.com/ffa/morder/order/list" },
    setTimeout,
  };
  missingCtxObj.globalThis = missingCtxObj;
  const missingCtx = vm.createContext(missingCtxObj);
  vm.runInContext(
    `${DOM_HELPERS_JS}\ndelete globalThis[Symbol.for("app.rules.v1")];\nglobalThis.__extract = extractWeaverShortCode;`,
    missingCtx,
  );
  assert.throws(
    () => (missingCtxObj.__extract as (text: string) => string | undefined)("D1-12345-林阿姨"),
    /VALID_PROVINCE_SHORT_CODES/,
  );
});

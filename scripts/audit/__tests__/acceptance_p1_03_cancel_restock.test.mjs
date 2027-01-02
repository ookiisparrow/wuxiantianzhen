import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateP1CancelRestockArtifacts } from "../../acceptance/p1CancelRestockValidators.ts";
import { makeSolidPng } from "../../acceptance/redaction.ts";

test("P1-03-cancel-restock dedicated validator accepts valid 3-order bundle and rejects domain mutations", () => {
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-accept-p103-"));
  try {
    const extCtrl = "6926123487248621581";
    const extPre = "6926123487248621582";
    const extPost = "6926123487248621583";
    const batchId = "batch_20270114";
    const baseMs = 1798720000000;
    const pickedUpMs = baseMs + 20_000;
    const aftersaleReqMs = pickedUpMs + 120_000;
    const signMs = baseMs + 3_600_000;
    const reconcileMs = signMs + 360_000;
    const batchCreatedAt = baseMs + 14 * 86_400_000;
    const reconciledAt = batchCreatedAt + 60_000;
    const batchPaidAt = reconciledAt + 60_000;

    const specs = [
      { key: "control", ext: extCtrl, ord: "ord_c", pkg: "pkg_c", w: "usr_c", no: "ZJ26701", name: "织甲", rev: "rev_c", bag: "BAG-C1", trk: "YD201" },
      { key: "prePickupCancelBranch", ext: extPre, ord: "ord_p", pkg: "pkg_p", w: "usr_p", no: "ZJ26702", name: "织乙", rev: "rev_p", bag: "BAG-P1", trk: "YD202" },
      { key: "postPickupInterceptBranch", ext: extPost, ord: "ord_i", pkg: "pkg_i", w: "usr_i", no: "ZJ26703", name: "织丙", rev: "rev_i", bag: "BAG-I1", trk: "YD203" },
    ];

    const makeBaseDb = () => {
      const ledgerEntries = [
        {
          _id: "accrue:pkg_seed",
          eventType: "craft_accrue",
          bizId: "pkg_seed",
          createdAt: baseMs,
          lines: [
            { accountCode: "EXP_CRAFT_COST", debitFen: 6000, creditFen: 0 },
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 6000, subAccountId: "usr_w_live_01" },
          ],
        },
        {
          _id: "accrue_yarn:pkg_c",
          eventType: "yarn_accrue_ship",
          bizId: "pkg_c",
          createdAt: pickedUpMs,
          lines: [
            { accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 },
            { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: "usr_c" },
          ],
        },
        {
          _id: "ship_fee:pkg_c",
          eventType: "ship_fee",
          bizId: "pkg_c",
          createdAt: baseMs + 1100,
          lines: [
            { accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 },
            { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 },
          ],
        },
        {
          _id: "accrue:pkg_c",
          eventType: "craft_accrue",
          bizId: "pkg_c",
          createdAt: baseMs + 8 * 86_400_000,
          lines: [
            { accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 },
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_c" },
          ],
        },
        {
          _id: `payout:${batchId}:usr_c`,
          eventType: "payout",
          bizId: batchId,
          settlementBatchId: batchId,
          payeeId: "usr_c",
          createdAt: batchPaidAt,
          lines: [
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 2800, creditFen: 0, subAccountId: "usr_c" },
            { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 2800 },
          ],
        },
        {
          _id: "ship_fee:pkg_p",
          eventType: "ship_fee",
          bizId: "pkg_p",
          createdAt: baseMs + 1200,
          lines: [
            { accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 },
            { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 },
          ],
        },
        {
          _id: "ship_fee_adj:pkg_p:0",
          eventType: "ship_fee",
          bizId: "pkg_p",
          createdAt: baseMs + 5000,
          lines: [
            { accountCode: "ASSET_DOUYIN_AR", debitFen: 350, creditFen: 0 },
            { accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 0, creditFen: 350 },
          ],
        },
        {
          _id: "ship_fee:pkg_i",
          eventType: "ship_fee",
          bizId: "pkg_i",
          createdAt: baseMs + 1300,
          lines: [
            { accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 },
            { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 },
          ],
        },
        {
          _id: "accrue_yarn:pkg_i",
          eventType: "yarn_accrue_ship",
          bizId: "pkg_i",
          createdAt: pickedUpMs,
          lines: [
            { accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 },
            { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: "usr_i" },
          ],
        },
        {
          _id: "yarn_prepaid_ret:pkg_i",
          eventType: "yarn_prepaid_return",
          bizId: "pkg_i",
          payeeId: "usr_i",
          createdAt: aftersaleReqMs + 30_000,
          lines: [
            { accountCode: "LIAB_YARN_PREPAID_RETURN", debitFen: 400, creditFen: 0, subAccountId: "usr_i" },
            { accountCode: "EXP_MATERIAL_COST", debitFen: 0, creditFen: 400 },
          ],
        },
      ];

      return {
        collections: {
          orders: [
            { _id: "ord_c", externalOrderId: extCtrl, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "fulfilled" },
            { _id: "ord_p", externalOrderId: extPre, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "refunded" },
            { _id: "ord_i", externalOrderId: extPost, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "refunded" },
          ],
          orderPackages: [
            { _id: "pkg_seed", status: "settled_ready", assignedWeaverId: "usr_w_live_01" },
            { _id: "pkg_c", orderIds: ["ord_c"], externalOrderIds: [extCtrl], itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }], status: "settled", assignedWeaverId: "usr_c", signedAt: signMs, settleEligibleAt: signMs + 7 * 86_400_000, settledBatchId: batchId },
            { _id: "pkg_p", orderIds: ["ord_p"], externalOrderIds: [extPre], itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }], status: "cancelled_made", aftersaleState: "resolved", assignedWeaverId: "usr_p" },
            { _id: "pkg_i", orderIds: ["ord_i"], externalOrderIds: [extPost], itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }], status: "cancelled_made", aftersaleState: "resolved", aftersaleReturnTrackingNo: "SF103RET20260001", assignedWeaverId: "usr_i" },
          ],
          reviewers: [
            { _id: "revacc_rev_01", username: "rev_01", status: "active" },
          ],
          photoReviews: specs.map((s) => ({
            _id: s.rev,
            targetId: s.pkg,
            scene: "shipment_qc",
            duplicateFlag: false,
            weaverId: s.w,
            status: "approved",
            verdict: s.key === "control" ? "exquisite" : "pass",
            finalDecisionBy: "revacc_rev_01",
          })),
          reviewDecisions: specs.map((s) => ({
            _id: `dec_${s.rev}`,
            reviewId: s.rev,
            reviewerId: "revacc_rev_01",
            verdict: s.key === "control" ? "exquisite" : "pass",
          })),
          bagStickers: [
            { _id: "bs_c", code: "BAG-C1", weaverId: "usr_c", status: "bound", boundPackageId: "pkg_c" },
            { _id: "bs_p", code: "BAG-P1", weaverId: "usr_p", status: "void", boundPackageId: "pkg_p" },
            { _id: "bs_i", code: "BAG-I1", weaverId: "usr_i", status: "void", boundPackageId: "pkg_i" },
          ],
          shipments: [
            { _id: "ship_pkg_c", packageId: "pkg_c", trackingNo: "YD201", status: "signed", labelVerifiedAt: baseMs + 900, pickedUpAt: pickedUpMs, shippingCostFen: 350 },
            { _id: "ship_pkg_p", packageId: "pkg_p", trackingNo: "YD202", status: "cancelled", labelVerifiedAt: baseMs + 900, shippingCostFen: 0, shipFeeLedgerNetFen: 0, reconciledWaybillNetFen: 0 },
            { _id: "ship_pkg_i", packageId: "pkg_i", trackingNo: "YD203", status: "cancelled", labelVerifiedAt: baseMs + 900, pickedUpAt: pickedUpMs, shippingCostFen: 350 },
          ],
          refunds: [
            { _id: "ref_pkg_i", orderId: "ord_i", packageId: "pkg_i", channel: "douyin_online", amountFen: 5800, trigger: "in_transit_intercept", weaverCraftPolicy: "keep_as_stock", status: "succeeded", createdAt: aftersaleReqMs + 30_000 },
          ],
          tickets: [
            { _id: `tkt_dy_postship_ref_${extPost}`, relatedId: "pkg_i", type: "after_sale", status: "resolved" },
          ],
          weaverStock: [
            {
              _id: "stock_usr_p_TZ-SASA-01",
              weaverId: "usr_p",
              skuCode: "TZ-SASA-01",
              availableQty: 1,
              reservedQty: 0,
              items: [{ sourceType: "cancelled_order", sourcePkgId: "pkg_p", createdAt: baseMs + 4000 }],
              creditedByPkg: { pkg_p: 1 },
            },
            {
              _id: "stock_usr_i_TZ-SASA-01",
              weaverId: "usr_i",
              skuCode: "TZ-SASA-01",
              availableQty: 1,
              reservedQty: 0,
              items: [{ sourceType: "cancelled_order", sourcePkgId: "pkg_i", createdAt: aftersaleReqMs + 30_000 }],
              creditedByPkg: { pkg_i: 1 },
            },
          ],
          users: [
            { _id: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", bankCardLast4: "8821" },
            { _id: "usr_c", weaverNo: "ZJ26701", realName: "织甲", bankCardLast4: "7761" },
            { _id: "usr_p", weaverNo: "ZJ26702", realName: "织乙" },
            { _id: "usr_i", weaverNo: "ZJ26703", realName: "织丙" },
          ],
          weaverAccounts: [
            { _id: "wa_seed", userId: "usr_w_live_01", payableBalanceFen: 6000, yarnPoolBalanceFen: 0, prepaidYarnBalanceFen: 0 },
            { _id: "wa_c", userId: "usr_c", payableBalanceFen: 0, yarnPoolBalanceFen: 400, prepaidYarnBalanceFen: 0 },
            { _id: "wa_p", userId: "usr_p", payableBalanceFen: 0, yarnPoolBalanceFen: 0, prepaidYarnBalanceFen: 0 },
            { _id: "wa_i", userId: "usr_i", payableBalanceFen: 0, yarnPoolBalanceFen: 400, prepaidYarnBalanceFen: 400 },
          ],
          settlementBatches: [{
            _id: batchId,
            status: "paid",
            createdAt: batchCreatedAt,
            paidAt: batchPaidAt,
            totalAmountFen: 8800,
            items: [
              { weaverId: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", amountFen: 6000, packageIds: ["pkg_seed"], status: "failed" },
              { weaverId: "usr_c", weaverNo: "ZJ26701", realName: "织甲", amountFen: 2800, packageIds: ["pkg_c"], status: "paid", paidAt: batchPaidAt },
            ],
          }],
          ledgerEntries,
          auditLog: [
            { _id: "aud_1", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 1 单", createdAt: reconcileMs },
          ],
        },
      };
    };

    const makeBaseStep07 = () => ({
      collections: {
        orders: specs.map((s) => ({ _id: s.ord, externalOrderId: s.ext, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "paid" })),
        orderPackages: specs.map((s) => ({
          _id: s.pkg,
          orderIds: [s.ord],
          externalOrderIds: [s.ext],
          itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }],
          assignedWeaverId: s.w,
          status: "ready_to_ship",
        })),
        shipments: specs.map((s) => ({ _id: `ship_${s.pkg}`, packageId: s.pkg, trackingNo: s.trk, status: "pickup_scheduled", shippingCostFen: 350 })),
        refunds: [],
        weaverStock: [],
        ledgerEntries: specs.map((s) => ({
          _id: `ship_fee:${s.pkg}`,
          eventType: "ship_fee",
          bizId: s.pkg,
          lines: [
            { accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 },
            { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 },
          ],
        })),
      },
    });

    const makeBaseStep08 = () => ({
      collections: {
        orders: [
          { _id: "ord_c", externalOrderId: extCtrl, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "paid" },
          { _id: "ord_p", externalOrderId: extPre, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "refunded" },
          { _id: "ord_i", externalOrderId: extPost, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "paid" },
        ],
        orderPackages: [
          { _id: "pkg_i", orderIds: ["ord_i"], externalOrderIds: [extPost], itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }], assignedWeaverId: "usr_i", status: "shipped", aftersaleState: "in_transit_intercept", aftersaleRequestedAt: aftersaleReqMs },
          { _id: "pkg_c", orderIds: ["ord_c"], externalOrderIds: [extCtrl], itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }], assignedWeaverId: "usr_c", status: "shipped" },
          { _id: "pkg_p", orderIds: ["ord_p"], externalOrderIds: [extPre], itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }], assignedWeaverId: "usr_p", status: "cancelled_made", aftersaleState: "resolved" },
        ],
        shipments: [
          { _id: "ship_pkg_i", packageId: "pkg_i", trackingNo: "YD203", status: "in_transit", pickedUpAt: pickedUpMs, shippingCostFen: 350 },
          { _id: "ship_pkg_c", packageId: "pkg_c", trackingNo: "YD201", status: "in_transit", pickedUpAt: pickedUpMs, shippingCostFen: 350 },
          { _id: "ship_pkg_p", packageId: "pkg_p", trackingNo: "YD202", status: "cancelled", shippingCostFen: 0 },
        ],
        tickets: [{ _id: `tkt_dy_postship_ref_${extPost}`, relatedId: "pkg_i", status: "open" }],
        refunds: [],
        weaverStock: [
          {
            _id: "stock_usr_p_TZ-SASA-01",
            weaverId: "usr_p",
            skuCode: "TZ-SASA-01",
            availableQty: 1,
            reservedQty: 0,
            items: [{ sourceType: "cancelled_order", sourcePkgId: "pkg_p", createdAt: baseMs + 4000 }],
            creditedByPkg: { pkg_p: 1 },
          },
        ],
        ledgerEntries: [],
      },
    });

    const makeBaseStep10 = () => ({
      collections: {
        orders: [
          { _id: "ord_c", externalOrderId: extCtrl, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "paid" },
          { _id: "ord_p", externalOrderId: extPre, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "refunded" },
          { _id: "ord_i", externalOrderId: extPost, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "refunded" },
        ],
        orderPackages: [
          { _id: "pkg_c", orderIds: ["ord_c"], externalOrderIds: [extCtrl], itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }], assignedWeaverId: "usr_c", status: "shipped" },
          { _id: "pkg_p", orderIds: ["ord_p"], externalOrderIds: [extPre], itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }], assignedWeaverId: "usr_p", status: "cancelled_made", aftersaleState: "resolved" },
          { _id: "pkg_i", orderIds: ["ord_i"], externalOrderIds: [extPost], itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }], assignedWeaverId: "usr_i", status: "cancelled_made", aftersaleState: "resolved", aftersaleReturnTrackingNo: "SF103RET20260001" },
        ],
        shipments: [
          { _id: "ship_pkg_c", packageId: "pkg_c", trackingNo: "YD201", status: "in_transit", pickedUpAt: pickedUpMs, shippingCostFen: 350 },
          { _id: "ship_pkg_p", packageId: "pkg_p", trackingNo: "YD202", status: "cancelled", shippingCostFen: 0 },
          { _id: "ship_pkg_i", packageId: "pkg_i", trackingNo: "YD203", status: "cancelled", pickedUpAt: pickedUpMs, shippingCostFen: 350 },
        ],
        refunds: [
          { _id: "ref_pkg_i", orderId: "ord_i", packageId: "pkg_i", channel: "douyin_online", amountFen: 5800, trigger: "in_transit_intercept", weaverCraftPolicy: "keep_as_stock", status: "succeeded", createdAt: aftersaleReqMs + 30_000 },
        ],
        tickets: [{ _id: `tkt_dy_postship_ref_${extPost}`, relatedId: "pkg_i", type: "after_sale", status: "resolved" }],
        weaverStock: [
          {
            _id: "stock_usr_p_TZ-SASA-01",
            weaverId: "usr_p",
            skuCode: "TZ-SASA-01",
            availableQty: 1,
            reservedQty: 0,
            items: [{ sourceType: "cancelled_order", sourcePkgId: "pkg_p", createdAt: baseMs + 4000 }],
            creditedByPkg: { pkg_p: 1 },
          },
          {
            _id: "stock_usr_i_TZ-SASA-01",
            weaverId: "usr_i",
            skuCode: "TZ-SASA-01",
            availableQty: 1,
            reservedQty: 0,
            items: [{ sourceType: "cancelled_order", sourcePkgId: "pkg_i", createdAt: aftersaleReqMs + 30_000 }],
            creditedByPkg: { pkg_i: 1 },
          },
        ],
        ledgerEntries: [],
      },
    });

    const makeBaseChaos = () => ({
      submittedOnlinePosts: specs.map((s, idx) => ({
        ts: baseMs + 800 + idx * 10,
        carrierCode: "yunda",
        orderIds: [s.ext],
        trackingNos: [s.trk],
      })),
      cancelledTrackingNos: ["YD202"],
    });

    const makeBaseSummary = () => ({
      ok: true,
      externalOrderId: extCtrl,
      allowedOrderIds: [extCtrl, extPre, extPost],
      chain: { settlementBatchId: batchId, returnedPayeeWeaverId: "usr_w_live_01", returnedPayeeRetainedFen: 6000 },
      branches: {
        control: { externalOrderId: extCtrl, orderId: "ord_c", packageId: "pkg_c", fulfillWeaverId: "usr_c", reviewId: "rev_c", bagCode: "BAG-C1", trackingNo: "YD201" },
        prePickupCancelBranch: { externalOrderId: extPre, orderId: "ord_p", packageId: "pkg_p", fulfillWeaverId: "usr_p", reviewId: "rev_p", bagCode: "BAG-P1", trackingNo: "YD202" },
        postPickupInterceptBranch: { externalOrderId: extPost, orderId: "ord_i", packageId: "pkg_i", fulfillWeaverId: "usr_i", reviewId: "rev_i", bagCode: "BAG-I1", trackingNo: "YD203", returnTrackingNo: "SF103RET20260001" },
      },
      preCancelChecks: {
        duplicateConfirmCancelCode: "INVALID_STATE_TRANSITION",
        secondPostCancelReconcileUpdatedBills: 0,
        weaverWorkClearedVerified: true,
        f4OverdrawClaimRejectedCode: "INSUFFICIENT_YARN_POOL",
      },
      postInterceptChecks: {
        duplicateAlreadyPickedUpCode: "CAS_CONFLICT",
        duplicateResolveInterceptCode: "INVALID_STATE_TRANSITION",
        adminReturnTrackingSavedToastVerified: true,
        adminInterceptResolvedToastVerified: true,
        adminOpenAftersaleCountAfterResolve: 0,
      },
      clockChecks: { clockSamplingDeltaMs: 80, externalSignMs: signMs, reconcileNowMs: reconcileMs },
      previewAudit: { spy: { isMocked: false, callCount: 2, successCount: 2, failCount: 0, calls: [{ current: "http://127.0.0.1/f.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }, { current: "http://127.0.0.1/s.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }] } },
      modalAudit: { isMocked: false, callCount: 1, confirmCount: 1, cancelCount: 0, titles: ["退出审核"] },
      dailyReconcile: { ok: true, failedCount: 0, mismatchCount: 0, settledReadyCount: 0, reconciledWeavers: 3, mismatches: [] },
      consoleProbesVerified: ["[P103_PROBE_1]", "[P103_PROBE_2]"],
    });

    const writeFixture = (mut = {}) => {
      const db = makeBaseDb();
      if (mut.db) mut.db(db);
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-final.json"), JSON.stringify(db), "utf8");
      const s07 = makeBaseStep07();
      if (mut.s07) mut.s07(s07);
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step07-pre-cancel-freight.json"), JSON.stringify(s07), "utf8");
      const s08 = makeBaseStep08();
      if (mut.s08) mut.s08(s08);
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step08-in-transit-intercept.json"), JSON.stringify(s08), "utf8");
      const s10 = makeBaseStep10();
      if (mut.s10) mut.s10(s10);
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step10-unsign-control.json"), JSON.stringify(s10), "utf8");
      const chaos = makeBaseChaos();
      if (mut.chaos) mut.chaos(chaos);
      fs.writeFileSync(path.join(tmpRun, "twin-chaos-state-final.json"), JSON.stringify(chaos), "utf8");
      const csvLines = [
        "收款户名,收款银行账号,金额(元),备注(附订单台账批次)",
        `林织巧,621483******8821,60.00,WV-JZH-001-202701上·无限天真委托加工费·${batchId}·共1包`,
        `织甲,621483******7761,28.00,ZJ26701-202701上·无限天真委托加工费·${batchId}·共1包`,
      ].join("\n");
      fs.writeFileSync(path.join(tmpRun, "bank-payout-redacted.csv"), `\uFEFF${csvLines}\n`, "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-receipt-controls.json"), JSON.stringify({
        negativeControls: {
          missingReceiptRow: "rejected: ok",
          amountMismatch: "rejected: ok",
          wrongTargetCardSameLast4: "rejected: ok",
          wrongReturnedCardSameLast4: "rejected: ok",
          sameDayOtherBatchInMemo: "rejected: ok",
        },
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-return-receipt-redacted.json"), JSON.stringify({
        batchId,
        exportedTotalFen: 8800,
        batchCreatedAtUtcMs: batchCreatedAt,
        reconciledAtUtcMs: reconciledAt,
        receipts: [
          { weaverId: "usr_w_live_01", payeeName: "林织巧", cardNoOrMask: "621483******8821", amountFen: 6000, status: "RETURNED", returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET" },
          { weaverId: "usr_c", payeeName: "织甲", cardNoOrMask: "621483******7761", amountFen: 2800, status: "SUCCESS", bankTxnNo: "CMB2027011401" },
        ],
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "mp-console.log"), "[P103_PROBE_1]\n[P103_PROBE_2]\n", "utf8");
      fs.writeFileSync(path.join(tmpRun, "08a-step03-reviewer-card.jpg"), Buffer.concat([makeSolidPng(20, 20, [10, 20, 30]), Buffer.alloc(600, 1)]));
      fs.writeFileSync(path.join(tmpRun, "08b-step03-preview-front.jpg"), Buffer.concat([makeSolidPng(22, 22, [40, 50, 60]), Buffer.alloc(600, 2)]));
      fs.writeFileSync(path.join(tmpRun, "08c-step03-preview-side.jpg"), Buffer.concat([makeSolidPng(24, 24, [70, 80, 90]), Buffer.alloc(600, 3)]));
    };

    writeFixture();
    const okRes = validateP1CancelRestockArtifacts({ runDir: tmpRun, summary: makeBaseSummary() });
    assert.deepEqual(
      {
        orderPaidFen: okRes.financialSummary.orderPaidFen,
        yarnAccrualFen: okRes.financialSummary.yarnAccrualFen,
        freightNetFen: okRes.financialSummary.freightNetFen,
        craftFeeFen: okRes.financialSummary.craftFeeFen,
        settledPaidFen: okRes.financialSummary.settledPaidFen,
        returnedRetainedFen: okRes.financialSummary.returnedRetainedFen,
      },
      { orderPaidFen: 5800, yarnAccrualFen: 800, freightNetFen: 700, craftFeeFen: 2800, settledPaidFen: 2800, returnedRetainedFen: 6000 },
    );
    assert.equal(okRes.financialSummary.ledgerTotalDebitFen, okRes.financialSummary.ledgerTotalCreditFen);

    const mutations = [
      ["in-transit and availableQty=1 in step08", { s08: (s) => { s.collections.weaverStock = [{ _id: "stock_usr_i_TZ-SASA-01", weaverId: "usr_i", skuCode: "TZ-SASA-01", availableQty: 1, items: [] }]; } }, /availableQty=1/],
      ["active stock item referencing in-transit pkg in step08", { s08: (s) => { s.collections.weaverStock = [{ _id: "stock_other", weaverId: "usr_x", skuCode: "TZ-SASA-01", availableQty: 1, items: [{ sourcePkgId: "pkg_i" }] }]; } }, /active sellable stock item/],
      ["missing ship_fee_adj:pkg_p:0 in final", { db: (db) => { db.collections.ledgerEntries = db.collections.ledgerEntries.filter((e) => e._id !== "ship_fee_adj:pkg_p:0"); } }, /ship_fee_adj:pkg_p:0/],
      ["non-zero shippingCostFen on preCancel in final", { db: (db) => { db.collections.shipments[1].shippingCostFen = 350; } }, /shippingCostFen must be 0/],
      ["unvoided bagSticker on preCancel", { db: (db) => { db.collections.bagStickers[1].status = "bound"; } }, /bagSticker\.status must be void/],
      ["uncancelled shipment on preCancel", { db: (db) => { db.collections.shipments[1].status = "pickup_scheduled"; } }, /ship\.status must be cancelled/],
      ["double restock availableQty=2 on preCancel", { db: (db) => { db.collections.weaverStock[0].availableQty = 2; } }, /availableQty=1/],
      ["twin cancelledTrackingNos missing preCancel trackingNo", { chaos: (c) => { c.cancelledTrackingNos = []; } }, /cancelledTrackingNos must equal/],
      ["twin cancelledTrackingNos erroneously includes postIntercept", { chaos: (c) => { c.cancelledTrackingNos = ["YD202", "YD203"]; } }, /cancelledTrackingNos must equal/],
      ["postIntercept aftersaleRequestedAt <= pickedUpAt", { s08: (s) => { s.collections.orderPackages[0].aftersaleRequestedAt = pickedUpMs; } }, /aftersaleRequestedAt/],
      ["missing yarn_prepaid_ret:pkg_i ledger entry", { db: (db) => { db.collections.ledgerEntries = db.collections.ledgerEntries.filter((e) => e._id !== "yarn_prepaid_ret:pkg_i"); } }, /expected exactly 3 ledger entries/],
      ["open tkt_dy_postship_ref ticket in final", { db: (db) => { db.collections.tickets[0].status = "open"; } }, /must be resolved/],
      ["cancelled weaver leaking into settlementBatches.items", { db: (db) => { db.collections.settlementBatches[0].items.push({ weaverId: "usr_p", weaverNo: "ZJ26702", realName: "织乙", amountFen: 2800, packageIds: ["pkg_p"], status: "paid" }); } }, /Expected exactly 2 batch items/],
      ["mocked wx.previewImage", { sum: (s) => { s.previewAudit.spy.isMocked = true; } }, /wx\.previewImage/],
      ["wrong f4OverdrawClaimRejectedCode", { sum: (s) => { s.preCancelChecks.f4OverdrawClaimRejectedCode = "OK"; } }, /f4OverdrawClaimRejectedCode/],
      ["missing returnTrackingNo on resolved postIntercept pkg", { db: (db) => { delete db.collections.orderPackages[3].aftersaleReturnTrackingNo; } }, /aftersaleReturnTrackingNo mismatch/],
      ["duplicate restock leaked to control weaver (#360)", { db: (db) => { const copy = structuredClone(db.collections.weaverStock[0]); copy.weaverId = "usr_c"; copy._id = "stock_usr_c_TZ-SASA-01"; db.collections.weaverStock.push(copy); } }, /unexpectedly restocked on weaver usr_c/],
      ["postIntercept refund amountFen mutated to 1 (#360)", { db: (db) => { db.collections.refunds[0].amountFen = 1; } }, /refund\.amountFen must be 5800/],
      ["step07 control branch missing pre-pickup freight (#360)", { s07: (s) => { s.collections.shipments[0].shippingCostFen = 0; s.collections.ledgerEntries = s.collections.ledgerEntries.filter((e) => e._id !== "ship_fee:pkg_c"); } }, /control step07: expected shippingCostFen=350/],
      ["twin extra uncancelled rebooking for preCancel (#360)", { chaos: (c) => { c.submittedOnlinePosts.push({ ts: baseMs + 900, carrierCode: "yunda", orderIds: [extPre], trackingNos: ["YT_REBOOK"] }); } }, /expected exactly 3 submittedOnlinePosts/],
      ["step08 preCancel restock duplicated onto seed weaver usr_w_live_01 (#390)", { s08: (s) => { s.collections.weaverStock.push({ _id: "stock_usr_w_live_01_TZ-SASA-01", weaverId: "usr_w_live_01", skuCode: "TZ-SASA-01", availableQty: 1, reservedQty: 0, items: [{ sourceType: "cancelled_order", sourcePkgId: "pkg_p", createdAt: baseMs + 4000 }], creditedByPkg: { pkg_p: 1 } }); } }, /step08 global restock.*unexpectedly restocked on weaver usr_w_live_01/],
      ["step10 preCancel restock duplicated onto seed weaver usr_w_live_01 (#390)", { s10: (s) => { s.collections.weaverStock.push({ _id: "stock_usr_w_live_01_TZ-SASA-01", weaverId: "usr_w_live_01", skuCode: "TZ-SASA-01", availableQty: 1, reservedQty: 0, items: [{ sourceType: "cancelled_order", sourcePkgId: "pkg_p", createdAt: baseMs + 4000 }], creditedByPkg: { pkg_p: 1 } }); } }, /step10 global restock.*unexpectedly restocked on weaver usr_w_live_01/],
      ["step10 postIntercept refund amountFen mutated to 1 while final remains 5800 (#390)", { s10: (s) => { s.collections.refunds[0].amountFen = 1; } }, /postIntercept step10: refund\.amountFen must be 5800/],
      ["all snapshots preCancel order & package SKU mutated to TZ-PAPA-01 while restocked as TZ-SASA-01 (#390)", {
        s07: (s) => { s.collections.orders.find((o) => o._id === "ord_p").skuCode = "TZ-PAPA-01"; s.collections.orderPackages.find((p) => p._id === "pkg_p").itemsSnapshot[0].skuCode = "TZ-PAPA-01"; },
        s08: (s) => { s.collections.orders.find((o) => o._id === "ord_p").skuCode = "TZ-PAPA-01"; s.collections.orderPackages.find((p) => p._id === "pkg_p").itemsSnapshot[0].skuCode = "TZ-PAPA-01"; },
        s10: (s) => { s.collections.orders.find((o) => o._id === "ord_p").skuCode = "TZ-PAPA-01"; s.collections.orderPackages.find((p) => p._id === "pkg_p").itemsSnapshot[0].skuCode = "TZ-PAPA-01"; },
        db: (db) => { db.collections.orders.find((o) => o._id === "ord_p").skuCode = "TZ-PAPA-01"; db.collections.orderPackages.find((p) => p._id === "pkg_p").itemsSnapshot[0].skuCode = "TZ-PAPA-01"; },
      }, /skuCode/],
      ["step08 preCancel order & package qty mutated to 2 (#390)", { s08: (s) => { s.collections.orders.find((o) => o._id === "ord_p").qty = 2; s.collections.orderPackages.find((p) => p._id === "pkg_p").itemsSnapshot[0].qty = 2; } }, /qty/],
      ["step10 postIntercept order & package SKU mutated to TZ-PAPA-01 (#390)", { s10: (s) => { s.collections.orders.find((o) => o._id === "ord_i").skuCode = "TZ-PAPA-01"; s.collections.orderPackages.find((p) => p._id === "pkg_i").itemsSnapshot[0].skuCode = "TZ-PAPA-01"; } }, /skuCode/],
      ["step08 preCancel restock availableQty mutated to 2 while final intact (#390)", { s08: (s) => { s.collections.weaverStock[0].availableQty = 2; } }, /step08 global restock.*availableQty=1/],
      ["control accrue:pkg_c.createdAt precedes externalSignMs (#390)", { db: (db) => { db.collections.ledgerEntries.find((e) => e._id === "accrue:pkg_c").createdAt = signMs - 1000; } }, /D\+7|settleEligibleAt/],
      ["control accrue:pkg_c.createdAt 1s before D+7 settleEligibleAt (#390)", { db: (db) => { db.collections.ledgerEntries.find((e) => e._id === "accrue:pkg_c").createdAt = signMs + 7 * 86_400_000 - 1000; } }, /D\+7|settleEligibleAt/],
      ["step10 premature accrue:pkg_c before sign (#390)", { s10: (s) => { s.collections.ledgerEntries.push({ _id: "accrue:pkg_c", eventType: "pkg_accrue", bizId: "pkg_c", createdAt: baseMs + 2000, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_c" }] }); } }, /step10.*0 craft accrual/],
      ["control reviewDecisions.verdict mutated to reject while photoReview stays approved (#390)", { db: (db) => { db.collections.reviewDecisions.find((d) => d.reviewId === "rev_c").verdict = "reject"; } }, /reviewDecision\.verdict|verdict/],
      ["preCancel reviewDecisions.verdict mutated to invalid value (#390)", { db: (db) => { db.collections.reviewDecisions.find((d) => d.reviewId === "rev_p").verdict = "unknown"; } }, /reviewDecision\.verdict|verdict/],
      ["control reviewDecisions.reviewerId mutated to self weaver usr_c (#390)", { db: (db) => { db.collections.reviewDecisions.find((d) => d.reviewId === "rev_c").reviewerId = "usr_c"; } }, /reviewerId/],
      ["self-review via reviewers.boundUserId=usr_c (#390 interrogate)", { db: (db) => { db.collections.reviewers[0].boundUserId = "usr_c"; } }, /boundUserId/],
      ["self-review via photoReview.claimedBy=usr_i (#390 interrogate)", { db: (db) => { db.collections.photoReviews[2].claimedBy = "usr_i"; } }, /claimedBy/],
      ["step08 intermediate archived_skip / reject photoReview tampering (#390 interrogate)", { s08: (s) => { s.collections.photoReviews = specs.map((sp) => ({ _id: sp.rev, targetId: sp.pkg, scene: "shipment_qc", duplicateFlag: false, weaverId: sp.w, status: sp.key === "control" ? "archived_skip" : "approved", verdict: "pass", finalDecisionBy: "revacc_rev_01" })); } }, /step08 control: expected approved/],
      ["cross-snapshot D+7 backdating via final ship pickedUpAt mismatch (#390 interrogate)", { db: (db) => { db.collections.shipments[0].pickedUpAt = baseMs + 1000; } }, /ship\.pickedUpAt diverged/],
      ["step10 non-canonical pre-D+7 craft accrual line & wallet balance (#390 interrogate)", { s10: (s) => { s.collections.ledgerEntries.push({ _id: "accrue_early:pkg_c", eventType: "custom", bizId: "ord_c", lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_c" }] }); } }, /step10: expected 0 craft accrual/],
      ["restocked preCancel clawed back via clawedBackByPkg (#390 interrogate)", { db: (db) => { db.collections.weaverStock[0].clawedBackByPkg = { pkg_p: 1 }; } }, /unexpectedly clawed back/],
      ["step08 non-branch seed weaver stock growth without sourcePkgId (#390 interrogate)", { s08: (s) => { s.collections.weaverStock.push({ _id: "stock_usr_w_live_01_TZ-SASA-01", weaverId: "usr_w_live_01", skuCode: "TZ-SASA-01", availableQty: 1, reservedQty: 0, items: [{ sourceType: "cancelled_order", createdAt: baseMs + 4000 }] }); } }, /non-branch stock usr_w_live_01::TZ-SASA-01 grew/],
      ["duplicate in_transit shipment decoy on restocked pkg_p (#390 interrogate)", { db: (db) => { db.collections.shipments.push({ _id: "ship_pkg_p_decoy", packageId: "pkg_p", trackingNo: "YD202", status: "in_transit" }); } }, /duplicate shipment docs/],
      ["rogue 1-fen in_transit_intercept refund doc in step10 (#390 interrogate)", { s10: (s) => { s.collections.refunds.push({ _id: "ref_rogue", orderId: "ord_rogue", packageId: "pkg_rogue", channel: "douyin_online", amountFen: 1, trigger: "in_transit_intercept", weaverCraftPolicy: "keep_as_stock", status: "succeeded", createdAt: aftersaleReqMs + 31_000 }); } }, /expected 1 total in_transit_intercept refund/],
      ["step10 refund createdAt omitted while final backdated (#390 interrogate)", { s10: (s) => { delete s.collections.refunds[0].createdAt; } }, /refund\.createdAt must be a positive safe-integer/],
    ];

    for (const [label, mut, pattern] of mutations) {
      writeFixture(mut);
      const sum = makeBaseSummary();
      if (mut.sum) mut.sum(sum);
      assert.throws(() => validateP1CancelRestockArtifacts({ runDir: tmpRun, summary: sum }), pattern, `Expected mutation "${label}" to fail`);
    }
  } finally {
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

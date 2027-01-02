import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateP1ReturnResaleArtifacts } from "../../acceptance/p1ReturnResaleValidators.ts";
import { makeSolidPng } from "../../acceptance/redaction.ts";

test("P1-04-return-resale dedicated validator accepts valid 3-order bundle and rejects domain mutations", () => {
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-accept-p104-"));
  try {
    const extCtrl = "6926124087248621581";
    const extRet = "6926124087248621582";
    const extResale = "6926124087248621583";
    const batchId = "batch_20270114";
    const baseMs = 1798720000000;
    const pickedUpMs = baseMs + 20_000;
    const signMs = baseMs + 3_600_000;
    const reconcileMs = signMs + 360_000;
    const aftersaleReqMs = signMs + 480_000;
    const d7Ms = signMs + 7 * 86_400_000 + 15_000;
    const stationMs = d7Ms + 3_600_000;
    const resaleMs = stationMs + 3_600_000;
    const batchCreatedAt = baseMs + 14 * 86_400_000;
    const reconciledAt = batchCreatedAt + 60_000;
    const batchPaidAt = reconciledAt + 60_000;

    const specs = [
      { key: "control", ext: extCtrl, ord: "ord_c", pkg: "pkg_c", w: "usr_c", no: "ZJ26801", name: "织甲", rev: "rev_c", bag: "BAG-C1", trk: "YD301" },
      { key: "returnResaleBranch", ext: extRet, ord: "ord_r", pkg: "pkg_r", w: "usr_r", no: "ZJ26802", name: "织乙", rev: "rev_r", bag: "BAG-R1", trk: "YD302" },
    ];

    const makeBaseDb = () => ({
      collections: {
        config: [
          {
            _id: "analyticsSnapshot",
            value: { excessStock: { weaverExcessQty: 0, returnStationQty: 0, totalQty: 0 } },
          },
        ],
        orders: [
          { _id: "ord_c", externalOrderId: extCtrl, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "fulfilled", createdAt: baseMs, paidAt: baseMs },
          { _id: "ord_r", externalOrderId: extRet, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "refunded", createdAt: baseMs, paidAt: baseMs },
          { _id: "ord_rs", externalOrderId: extResale, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "fulfilled", createdAt: resaleMs - 10_000, paidAt: resaleMs - 10_000 },
        ],
        orderPackages: [
          { _id: "pkg_seed", status: "settled_ready", assignedWeaverId: "usr_w_live_01" },
          { _id: "pkg_c", orderIds: ["ord_c"], externalOrderIds: [extCtrl], itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }], status: "settled", assignedWeaverId: "usr_c", signedAt: signMs, settleEligibleAt: signMs + 7 * 86_400_000, settledBatchId: batchId },
          { _id: "pkg_r", orderIds: ["ord_r"], externalOrderIds: [extRet], itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }], status: "returned", aftersaleState: "resolved", aftersaleReturnTrackingNo: "SF104RET20260001", assignedWeaverId: "usr_r", signedAt: signMs, settleEligibleAt: signMs + 7 * 86_400_000 },
          { _id: "pkg_rs", orderIds: ["ord_rs"], externalOrderIds: [extResale], itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }], status: "cancelled_full", aftersaleState: "resolved", aftersaleNote: `该订单 ${extResale} 已由平台退货站点重售履约（退货单 ref_ord_r_1）` },
        ],
        externalOrderIndex: [
          { _id: `douyin_online:${extCtrl}`, orderId: "ord_c", packageId: "pkg_c", indexPurpose: "fulfillment" },
          { _id: `douyin_online:${extRet}`, orderId: "ord_r", packageId: "pkg_r", indexPurpose: "fulfillment" },
          { _id: `douyin_online:${extResale}`, orderId: "ord_r", packageId: "pkg_r", indexPurpose: "resale_dedup", returnStationResale: true, resaleRefundId: "ref_ord_r_1" },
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
        dispatchOffers: [
          { _id: "offer_pkg_c_1", packageId: "pkg_c", attemptNo: 1, weaverId: "usr_c", status: "accepted", offeredAt: baseMs + 100, expireAt: baseMs + 3_600_100, respondedAt: baseMs + 500 },
          { _id: "offer_pkg_r_1", packageId: "pkg_r", attemptNo: 1, weaverId: "usr_r", status: "accepted", offeredAt: baseMs + 100, expireAt: baseMs + 3_600_100, respondedAt: baseMs + 500 },
        ],
        bagStickers: [
          { _id: "bs_c", code: "BAG-C1", weaverId: "usr_c", status: "bound", boundPackageId: "pkg_c" },
          { _id: "bs_r", code: "BAG-R1", weaverId: "usr_r", status: "bound", boundPackageId: "pkg_r" },
        ],
        shipments: [
          { _id: "ship_pkg_c", packageId: "pkg_c", trackingNo: "YD301", status: "signed", labelVerifiedAt: baseMs + 900, pickedUpAt: pickedUpMs, shippingCostFen: 350 },
          { _id: "ship_pkg_r", packageId: "pkg_r", trackingNo: "YD302", status: "signed", labelVerifiedAt: baseMs + 900, pickedUpAt: pickedUpMs, shippingCostFen: 350 },
        ],
        refunds: [
          {
            _id: "ref_ord_r_1",
            orderId: "ord_r",
            packageId: "pkg_r",
            channel: "douyin_online",
            trigger: "buyer_return_7d",
            weaverCraftPolicy: "keep_paid",
            status: "succeeded",
            amountFen: 5800,
            returnStationStatus: "resold",
            returnAdvanceFen: 1400,
            returnBalanceFen: 1400,
            resaleOrderId: extResale,
            createdAt: stationMs,
            resoldAt: resaleMs,
          },
        ],
        tickets: [
          { _id: `tkt_dy_postship_ref_${extRet}`, relatedId: "pkg_r", type: "after_sale", status: "resolved" },
        ],
        weaverStock: [],
        users: [
          { _id: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", bankCardLast4: "8821" },
          { _id: "usr_c", weaverNo: "ZJ26801", realName: "织甲", bankCardLast4: "7761" },
          { _id: "usr_r", weaverNo: "ZJ26802", realName: "织乙", bankCardLast4: "7762" },
        ],
        weaverAccounts: [
          { _id: "wa_seed", userId: "usr_w_live_01", payableBalanceFen: 6000, yarnPoolBalanceFen: 0, prepaidYarnBalanceFen: 0 },
          { _id: "wa_c", userId: "usr_c", payableBalanceFen: 0, yarnPoolBalanceFen: 400, prepaidYarnBalanceFen: 0 },
          { _id: "wa_r", userId: "usr_r", payableBalanceFen: 0, yarnPoolBalanceFen: 400, prepaidYarnBalanceFen: 0 },
        ],
        settlementBatches: [{
          _id: batchId,
          status: "paid",
          createdAt: batchCreatedAt,
          paidAt: batchPaidAt,
          totalAmountFen: 11600,
          items: [
            { weaverId: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", amountFen: 6000, packageIds: ["pkg_seed"], status: "failed" },
            { weaverId: "usr_c", weaverNo: "ZJ26801", realName: "织甲", amountFen: 2800, packageIds: ["pkg_c"], status: "paid", paidAt: batchPaidAt },
            { weaverId: "usr_r", weaverNo: "ZJ26802", realName: "织乙", amountFen: 2800, packageIds: [], status: "paid", paidAt: batchPaidAt },
          ],
        }],
        ledgerEntries: [
          {
            _id: "accrue:pkg_seed", eventType: "pkg_accrue", bizId: "pkg_seed", createdAt: baseMs,
            lines: [
              { accountCode: "EXP_CRAFT_COST", debitFen: 6000, creditFen: 0 },
              { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 6000, subAccountId: "usr_w_live_01" },
            ],
          },
          {
            _id: "accrue_yarn:pkg_c", eventType: "yarn_accrue_ship", bizId: "pkg_c", createdAt: pickedUpMs,
            lines: [
              { accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 },
              { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: "usr_c" },
            ],
          },
          {
            _id: "ship_fee:pkg_c", eventType: "ship_fee", bizId: "pkg_c", createdAt: baseMs + 1100,
            lines: [
              { accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 },
              { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 },
            ],
          },
          {
            _id: "accrue:pkg_c", eventType: "pkg_accrue", bizId: "pkg_c", createdAt: d7Ms,
            lines: [
              { accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 },
              { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_c" },
            ],
          },
          {
            _id: `payout:${batchId}:usr_c`, eventType: "payout", bizId: batchId, settlementBatchId: batchId, payeeId: "usr_c", createdAt: batchPaidAt,
            lines: [
              { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 2800, creditFen: 0, subAccountId: "usr_c" },
              { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 2800 },
            ],
          },
          {
            _id: "accrue_yarn:pkg_r", eventType: "yarn_accrue_ship", bizId: "pkg_r", createdAt: pickedUpMs,
            lines: [
              { accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 },
              { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: "usr_r" },
            ],
          },
          {
            _id: "ship_fee:pkg_r", eventType: "ship_fee", bizId: "pkg_r", createdAt: baseMs + 1200,
            lines: [
              { accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 },
              { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 },
            ],
          },
          {
            _id: "ret_adv:pkg_r", eventType: "return_advance", bizId: "pkg_r", payeeId: "usr_r", createdAt: stationMs,
            lines: [
              { accountCode: "EXP_CRAFT_COST", debitFen: 1400, creditFen: 0 },
              { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 1400, subAccountId: "usr_r" },
            ],
          },
          {
            _id: "ret_bal:pkg_r", eventType: "return_resale_balance", bizId: "pkg_r", payeeId: "usr_r", createdAt: resaleMs,
            lines: [
              { accountCode: "EXP_CRAFT_COST", debitFen: 1400, creditFen: 0 },
              { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 1400, subAccountId: "usr_r" },
            ],
          },
          {
            _id: `payout:${batchId}:usr_r`, eventType: "payout", bizId: batchId, settlementBatchId: batchId, payeeId: "usr_r", createdAt: batchPaidAt,
            lines: [
              { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 2800, creditFen: 0, subAccountId: "usr_r" },
              { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 2800 },
            ],
          },
        ],
        auditLog: [
          { _id: "aud_1", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 2 单", createdAt: reconcileMs },
        ],
      },
    });

    const makeBaseStep06 = () => ({
      collections: {
        orderPackages: [
          { _id: "pkg_c", status: "shipped", assignedWeaverId: "usr_c" },
          { _id: "pkg_r", status: "shipped", assignedWeaverId: "usr_r" },
        ],
        shipments: [
          { _id: "ship_pkg_c", packageId: "pkg_c", status: "in_transit" },
          { _id: "ship_pkg_r", packageId: "pkg_r", status: "in_transit" },
        ],
      },
    });

    const makeBaseStep07 = () => ({
      collections: {
        orderPackages: [
          { _id: "pkg_c", status: "settled_ready", assignedWeaverId: "usr_c", signedAt: signMs, settleEligibleAt: signMs + 7 * 86_400_000 },
          { _id: "pkg_r", status: "signed", assignedWeaverId: "usr_r", aftersaleState: "signed_return_pending", signedAt: signMs, settleEligibleAt: signMs + 7 * 86_400_000, aftersaleRequestedAt: aftersaleReqMs, aftersaleReturnTrackingNo: "SF104RET20260001" },
        ],
        tickets: [{ _id: `tkt_dy_postship_ref_${extRet}`, relatedId: "pkg_r", status: "open" }],
        weaverAccounts: [
          { _id: "wa_c", userId: "usr_c", payableBalanceFen: 2800 },
          { _id: "wa_r", userId: "usr_r", payableBalanceFen: 0 },
        ],
        ledgerEntries: [
          { _id: "accrue:pkg_c", eventType: "pkg_accrue", bizId: "pkg_c", createdAt: d7Ms, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_c" }] },
        ],
      },
    });

    const makeBaseStep08 = () => ({
      collections: {
        config: [{ _id: "analyticsSnapshot", value: { excessStock: { weaverExcessQty: 0, returnStationQty: 1, totalQty: 1 } } }],
        orders: [{ _id: "ord_r", skuCode: "TZ-SASA-01", qty: 1, status: "refunded", totalPaidFen: 5800 }],
        orderPackages: [
          { _id: "pkg_r", itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1 }], status: "returned", assignedWeaverId: "usr_r", aftersaleState: "resolved", aftersaleReturnTrackingNo: "SF104RET20260001" },
          { _id: "pkg_c", status: "settled_ready", assignedWeaverId: "usr_c", signedAt: signMs, settleEligibleAt: signMs + 7 * 86_400_000 },
        ],
        refunds: [{
          _id: "ref_ord_r_1", orderId: "ord_r", packageId: "pkg_r", channel: "douyin_online", trigger: "buyer_return_7d",
          weaverCraftPolicy: "keep_paid", status: "succeeded", amountFen: 5800, returnStationStatus: "received_at_station",
          returnAdvanceFen: 1400, returnBalanceFen: 1400, createdAt: stationMs,
        }],
        weaverStock: [],
        weaverAccounts: [{ _id: "wa_r", userId: "usr_r", payableBalanceFen: 1400, yarnPoolBalanceFen: 400, prepaidYarnBalanceFen: 0 }],
        ledgerEntries: [
          { _id: "accrue:pkg_c", eventType: "pkg_accrue", bizId: "pkg_c", createdAt: d7Ms, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_c" }] },
          { _id: "accrue_yarn:pkg_r", eventType: "yarn_accrue_ship", bizId: "pkg_r", lines: [{ accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: "usr_r" }] },
          { _id: "ship_fee:pkg_r", eventType: "ship_fee", bizId: "pkg_r", lines: [{ accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 }, { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 }] },
          { _id: "ret_adv:pkg_r", eventType: "return_advance", bizId: "pkg_r", payeeId: "usr_r", createdAt: stationMs, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 1400, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 1400, subAccountId: "usr_r" }] },
        ],
      },
    });

    const makeBaseChaos = () => ({
      submittedOnlinePosts: [
        { ts: baseMs + 800, carrierCode: "yunda", orderIds: [extCtrl], trackingNos: ["YD301"] },
        { ts: baseMs + 850, carrierCode: "yunda", orderIds: [extRet], trackingNos: ["YD302"] },
      ],
      cancelledTrackingNos: [],
    });

    const makeBaseBankReceipt = () => ({
      batchId,
      exportedTotalFen: 11600,
      batchCreatedAtUtcMs: batchCreatedAt,
      reconciledAtUtcMs: reconciledAt,
      receipts: [
        { weaverId: "usr_w_live_01", payeeName: "林织巧", cardNoOrMask: "621483******8821", amountFen: 6000, status: "RETURNED", returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET" },
        { weaverId: "usr_c", payeeName: "织甲", cardNoOrMask: "621483******7761", amountFen: 2800, status: "SUCCESS", bankTxnNo: "CMB2027011401" },
        { weaverId: "usr_r", payeeName: "织乙", cardNoOrMask: "621483******7762", amountFen: 2800, status: "SUCCESS", bankTxnNo: "CMB2027011402" },
      ],
    });

    const makeBaseCsv = () => "\uFEFF" + [
      "收款户名,收款银行账号,金额(元),备注(附订单台账批次)",
      `林织巧,621483******8821,60.00,WV-JZH-001-202701上·无限天真委托加工费·${batchId}·共1包`,
      `织甲,621483******7761,28.00,ZJ26801-202701上·无限天真委托加工费·${batchId}·共1包`,
      `织乙,621483******7762,28.00,ZJ26802-202701上·无限天真委托加工费·${batchId}·共1包`,
    ].join("\n") + "\n";

    const makeBaseSummary = () => ({
      ok: true,
      externalOrderId: extCtrl,
      allowedOrderIds: [extCtrl, extRet, extResale],
      chain: { settlementBatchId: batchId, returnedPayeeWeaverId: "usr_w_live_01", returnedPayeeRetainedFen: 6000 },
      branches: {
        control: { externalOrderId: extCtrl, orderId: "ord_c", packageId: "pkg_c", fulfillWeaverId: "usr_c", reviewId: "rev_c", bagCode: "BAG-C1", trackingNo: "YD301" },
        returnResaleBranch: {
          externalOrderId: extRet, orderId: "ord_r", packageId: "pkg_r", fulfillWeaverId: "usr_r", reviewId: "rev_r",
          bagCode: "BAG-R1", trackingNo: "YD302", returnTrackingNo: "SF104RET20260001", refundId: "ref_ord_r_1",
          resaleExternalOrderId: extResale, resaleOrderId: "ord_rs", resaleCancelledPackageId: "pkg_rs",
        },
      },
      returnResaleChecks: {
        d7FrozenPayableBeforeStationFen: 0,
        duplicateRecordStationCode: "INVALID_STATE_TRANSITION",
        sameOrderResaleRejectedCode: "VALIDATION_ERROR",
        duplicateCompleteResaleCode: "INVALID_STATE_TRANSITION",
        resaleLookupDedupFlag: true,
        postResaleSyncCreatedPackages: 0,
        postResaleDispatchCount: 0,
        mpStage1PayableYuan: "14.00",
        mpStage2PayableYuan: "28.00",
        adminReturnTrackingSavedToastVerified: true,
        adminReturnStationRecordedToastVerified: true,
        adminResaleSettledToastVerified: true,
        adminOpenAftersaleCountAfterResale: 0,
      },
      clockChecks: { clockSamplingDeltaMs: 80, externalSignMs: signMs, reconcileNowMs: reconcileMs },
      previewAudit: { spy: { isMocked: false, callCount: 2, successCount: 2, failCount: 0, calls: [{ current: "http://127.0.0.1/f.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }, { current: "http://127.0.0.1/s.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }] } },
      modalAudit: { isMocked: false, callCount: 1, confirmCount: 1, cancelCount: 0, titles: ["退出审核"] },
      dailyReconcile: { ok: true, failedCount: 0, mismatchCount: 0, settledReadyCount: 0, reconciledWeavers: 3, mismatches: [] },
      consoleProbesVerified: ["[P104_PROBE_1]", "[P104_PROBE_2]"],
    });

    const writeFixture = (mut = {}) => {
      const db = makeBaseDb();
      if (mut.db) mut.db(db);
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-final.json"), JSON.stringify(db), "utf8");
      const s06 = makeBaseStep06();
      if (mut.s06) mut.s06(s06);
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step06-unsign-control.json"), JSON.stringify(s06), "utf8");
      const s07 = makeBaseStep07();
      if (mut.s07) mut.s07(s07);
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step07-signed-return-pending.json"), JSON.stringify(s07), "utf8");
      const s08 = makeBaseStep08();
      if (mut.s08) mut.s08(s08);
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step08-return-at-station.json"), JSON.stringify(s08), "utf8");
      const chaos = makeBaseChaos();
      if (mut.chaos) mut.chaos(chaos);
      fs.writeFileSync(path.join(tmpRun, "twin-chaos-state-final.json"), JSON.stringify(chaos), "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-payout-redacted.csv"), mut.csv ? mut.csv(makeBaseCsv()) : makeBaseCsv(), "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-receipt-controls.json"), JSON.stringify({
        negativeControls: {
          missingReceiptRow: "rejected: ok",
          amountMismatch: "rejected: ok",
          wrongTargetCardSameLast4: "rejected: ok",
          wrongReturnedCardSameLast4: "rejected: ok",
          sameDayOtherBatchInMemo: "rejected: ok",
        },
      }), "utf8");
      const bank = makeBaseBankReceipt();
      if (mut.bank) mut.bank(bank);
      fs.writeFileSync(path.join(tmpRun, "bank-return-receipt-redacted.json"), JSON.stringify(bank), "utf8");
      fs.writeFileSync(path.join(tmpRun, "mp-console.log"), "[P104_PROBE_1]\n[P104_PROBE_2]\n", "utf8");
      fs.writeFileSync(path.join(tmpRun, "08a-step03-reviewer-card.jpg"), Buffer.concat([makeSolidPng(20, 20, [10, 20, 30]), Buffer.alloc(600, 1)]));
      fs.writeFileSync(path.join(tmpRun, "08b-step03-preview-front.jpg"), Buffer.concat([makeSolidPng(22, 22, [40, 50, 60]), Buffer.alloc(600, 2)]));
      fs.writeFileSync(path.join(tmpRun, "08c-step03-preview-side.jpg"), Buffer.concat([makeSolidPng(24, 24, [70, 80, 90]), Buffer.alloc(600, 3)]));
    };

    writeFixture();
    const okRes = validateP1ReturnResaleArtifacts({ runDir: tmpRun, summary: makeBaseSummary() });
    assert.deepEqual(
      {
        orderPaidFen: okRes.financialSummary.orderPaidFen,
        yarnAccrualFen: okRes.financialSummary.yarnAccrualFen,
        freightNetFen: okRes.financialSummary.freightNetFen,
        craftFeeFen: okRes.financialSummary.craftFeeFen,
        settledPaidFen: okRes.financialSummary.settledPaidFen,
        returnedRetainedFen: okRes.financialSummary.returnedRetainedFen,
      },
      { orderPaidFen: 11600, yarnAccrualFen: 800, freightNetFen: 700, craftFeeFen: 5600, settledPaidFen: 5600, returnedRetainedFen: 6000 },
    );
    assert.equal(okRes.financialSummary.ledgerTotalDebitFen, okRes.financialSummary.ledgerTotalCreditFen);

    const mutations = [
      ["non-default F-3 douyinReturnAdvanceBp=6000", { db: (db) => { db.collections.config.push({ _id: "settlementPolicy", value: { douyinReturnAdvanceBp: 6000 } }); } }, /F-3 default violation/],
      ["wrong 50% advance 1500/1300", { db: (db) => { db.collections.refunds[0].returnAdvanceFen = 1500; db.collections.refunds[0].returnBalanceFen = 1300; } }, /returnAdvanceFen must be 1400/],
      ["extra accrue:pkg_r on returned package", { db: (db) => { db.collections.ledgerEntries.push({ _id: "accrue:pkg_r", eventType: "pkg_accrue", bizId: "pkg_r", createdAt: d7Ms, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_r" }] }); } }, /expected exactly 5 ledger entries/],
      ["missing ret_bal:pkg_r while resold", { db: (db) => { db.collections.ledgerEntries = db.collections.ledgerEntries.filter((e) => e._id !== "ret_bal:pkg_r"); } }, /expected exactly 5 ledger entries/],
      ["double yarn_accrue_ship on returned package", { db: (db) => { db.collections.ledgerEntries.push({ _id: "accrue_yarn:pkg_r:dup", eventType: "yarn_accrue_ship", bizId: "pkg_r", createdAt: pickedUpMs + 1, lines: [{ accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: "usr_r" }] }); } }, /expected exactly 5 ledger entries/],
      ["returned package restocked into weaverStock", { db: (db) => { db.collections.weaverStock.push({ _id: "stock_usr_r_TZ-SASA-01", weaverId: "usr_r", skuCode: "TZ-SASA-01", availableQty: 1, items: [{ sourcePkgId: "pkg_r" }] }); } }, /unexpected active weaverStock/],
      ["step07 D+7 freeze broken (settled_ready)", { s07: (s) => { s.collections.orderPackages[1].status = "settled_ready"; } }, /must stay signed while frozen/],
      ["step08 excessStock.returnStationQty != 1", { s08: (s) => { s.collections.config[0].value.excessStock.returnStationQty = 0; } }, /excessStock must reflect exactly 1/],
      ["final excessStock.returnStationQty != 0", { db: (db) => { db.collections.config[0].value.excessStock.returnStationQty = 1; } }, /final excessStock must have 0 return-station items/],
      ["step08 excessStock.weaverExcessQty mismatch", { s08: (s) => { s.collections.weaverStock.push({ _id: "stock_seed_1", weaverId: "usr_seed", skuCode: "TZ-SASA-01", availableQty: 3, items: [{ sourcePkgId: "pkg_seed" }] }); } }, /excessStock must reflect exactly 1 return-station item and match weaverStock/],
      ["open watchdog ticket in final", { db: (db) => { db.collections.tickets.push({ _id: "tkt_watch_aftersale_signed_return_pending_pkg_r", relatedId: "pkg_r", status: "open" }); } }, /watchdog ticket tkt_watch_aftersale_signed_return_pending_pkg_r must be resolved/],
      ["broken link1/2 refund.orderId mismatch", { db: (db) => { db.collections.refunds[0].orderId = "ord_c"; } }, /refund\.orderId mismatch/],
      ["broken link2/4 refund.resaleOrderId equals original", { db: (db) => { db.collections.refunds[0].resaleOrderId = extRet; } }, /refund\.resaleOrderId must equal resaleExternalOrderId/],
      ["broken link4a missing resale_dedup indexPurpose", { db: (db) => { db.collections.externalOrderIndex[2].indexPurpose = "fulfillment"; } }, /indexPurpose must be resale_dedup/],
      ["broken link4b resale dup pkg left in confirming", { db: (db) => { db.collections.orderPackages[3].status = "confirming"; } }, /resale dup package must be cancelled_full/],
      ["broken link4c resale order not fulfilled", { db: (db) => { db.collections.orders[2].status = "paid"; } }, /resale order status must be fulfilled/],
      ["open tkt_dy_postship_ref ticket in final", { db: (db) => { db.collections.tickets[0].status = "open"; } }, /must be resolved/],
      ["redacted CSV memo 共0包 for return-station weaver", { csv: (c) => c.replace("ZJ26802-202701上·无限天真委托加工费·batch_20270114·共1包", "ZJ26802-202701上·无限天真委托加工费·batch_20270114·共0包") }, /package count mismatch/],
      ["mocked wx.previewImage", { sum: (s) => { s.previewAudit.spy.isMocked = true; } }, /wx\.previewImage/],
      ["mocked wx.showModal", { sum: (s) => { s.modalAudit.isMocked = true; } }, /wx\.showModal/],
      ["duplicate paid settlementBatch for return weaver", { db: (db) => { db.collections.settlementBatches.push({ _id: "batch_dup", status: "paid", createdAt: batchCreatedAt, paidAt: batchPaidAt, totalAmountFen: 2800, items: [{ weaverId: "usr_r", amountFen: 2800, packageIds: [], status: "paid" }] }); } }, /duplicate settlement batch/],
      ["unlinked double payout ledger entry", { db: (db) => { db.collections.ledgerEntries.push({ _id: "payout:dup:usr_r", eventType: "payout", bizId: "dup", payeeId: "usr_phantom", createdAt: batchPaidAt, lines: [{ accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 2800, creditFen: 0 }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 2800 }] }); } }, /missing subAccountId/],
      ["seed failed package marked settled", { db: (db) => { db.collections.orderPackages[0].status = "settled"; db.collections.orderPackages[0].settledBatchId = batchId; } }, /must stay settled_ready/],
      ["top-level F-3 douyinReturnAdvanceBp shadowing", { db: (db) => { db.collections.config.push({ _id: "settlementPolicy", douyinReturnAdvanceBp: 6000, value: {} }); } }, /F-3 default violation/],
      ["step08 F-3 douyinReturnAdvanceBp=6000", { s08: (s) => { s.collections.config.push({ _id: "settlementPolicy", value: { douyinReturnAdvanceBp: 6000 } }); } }, /F-3 default violation/],
      ["resale_dedup index carrying parentExternalOrderId", { db: (db) => { db.collections.externalOrderIndex[2].parentExternalOrderId = extCtrl; } }, /must not carry parentExternalOrderId/],
      ["original fulfillment index carrying resaleRefundId", { db: (db) => { db.collections.externalOrderIndex[1].resaleRefundId = "ref_ord_r_1"; } }, /without resaleRefundId/],
      ["duplicate refund doc reusing resaleOrderId", { db: (db) => { db.collections.refunds.push({ ...db.collections.refunds[0], _id: "ref_dup_999", packageId: "pkg_other" }); } }, /expected 1 refund doc across package\/order\/resaleOrderId/],
      ["resale dup pkg carrying bagQrCode", { db: (db) => { db.collections.orderPackages[3].bagQrCode = "BAG-FAKE"; } }, /must have no bagQrCode/],
      ["returnTrackingNo equals outbound trackingNo", { db: (db) => { db.collections.orderPackages[2].aftersaleReturnTrackingNo = "YD302"; }, s07: (s) => { s.collections.orderPackages[1].aftersaleReturnTrackingNo = "YD302"; }, s08: (s) => { s.collections.orderPackages[0].aftersaleReturnTrackingNo = "YD302"; }, sum: (s) => { s.branches.returnResaleBranch.returnTrackingNo = "YD302"; } }, /returnTrackingNo distinct/],
      ["redacted CSV wrong memo period and description", { csv: (c) => c.replace(`ZJ26802-202701上·无限天真委托加工费·${batchId}·共1包`, `ZJ26802-WRONG·伪造描述·${batchId}·共1包`) }, /memo prefix segment mismatch/],
      ["step07 frozen package with premature ret_adv", { s07: (s) => { s.collections.ledgerEntries.push({ _id: "ret_adv:pkg_r", eventType: "return_advance", bizId: "pkg_r", lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 1400, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 1400, subAccountId: "usr_r" }] }); } }, /0 craft\/return accrual entries/],
      ["step08 premature alt ret_bal", { s08: (s) => { s.collections.ledgerEntries.push({ _id: "ret_bal:pkg_r:alt", eventType: "return_resale_balance", bizId: "pkg_r", lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 1400, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 1400, subAccountId: "usr_r" }] }); } }, /return_resale_balance must not exist yet/],
      ["payout ledger wrong settlementBatchId", { db: (db) => { const p = db.collections.ledgerEntries.find((e) => e._id === `payout:${batchId}:usr_r`); if (p) p.settlementBatchId = "batch_WRONG"; } }, /settlementBatchId mismatch/],
      ["resoldAt after batch paidAt", { db: (db) => { db.collections.refunds[0].resoldAt = batchPaidAt + 86_400_000; } }, /resoldAt must be <= batch\.paidAt/],
      ["final refund metadata mutated", { db: (db) => { db.collections.refunds[0].status = "rejected"; } }, /refund\.status mismatch/],
      ["step08 duplicate return_advance entry", { s08: (s) => { const adv = s.collections.ledgerEntries.find((e) => e._id === "ret_adv:pkg_r"); s.collections.ledgerEntries.push({ ...adv, _id: "ret_adv:pkg_r:duplicate" }); } }, /expected exactly 3 returnResale ledger entries/],
      ["ret_bal posted 1s before resale order created", { db: (db) => { const ord = db.collections.orders.find((o) => o._id === "ord_rs"); const bal = db.collections.ledgerEntries.find((e) => e._id === "ret_bal:pkg_r"); bal.createdAt = ord.createdAt - 1000; } }, /return_resale_balance createdAt.*cannot precede resale order/],
      ["refund resoldAt 1s before resale order created", { db: (db) => { const ord = db.collections.orders.find((o) => o._id === "ord_rs"); db.collections.refunds[0].resoldAt = ord.createdAt - 1000; } }, /refund\.resoldAt.*cannot precede resale order/],
      ["returned package assignedWeaverId swapped to control weaver", { db: (db) => { db.collections.orderPackages[2].assignedWeaverId = "usr_c"; } }, /assignedWeaverId/],
      ["returned bagSticker weaverId swapped to control weaver", { db: (db) => { db.collections.bagStickers[1].weaverId = "usr_c"; } }, /bagSticker/],
      ["returned dispatchOffer weaverId swapped to control weaver", { db: (db) => { db.collections.dispatchOffers[1].weaverId = "usr_c"; } }, /dispatchOffer/],
      ["bank receipt paid weaver mutated to RETURNED 1 fen", { bank: (b) => { const row = b.receipts.find((r) => r.weaverId === "usr_r"); Object.assign(row, { amountFen: 1, status: "RETURNED", returnReason: "FAKE" }); } }, /BANK_RECEIPT_/],
      ["bank receipt returned seed mutated to SUCCESS", { bank: (b) => { const row = b.receipts.find((r) => r.weaverId === "usr_w_live_01"); Object.assign(row, { status: "SUCCESS", bankTxnNo: "CMBFAKE01" }); } }, /BANK_RECEIPT_STATUS_MISMATCH/],
      ["bank receipt receipts emptied", { bank: (b) => { b.receipts = []; } }, /BANK_RECEIPT_MISSING/],
      ["redacted CSV memo period altered to 200001下", { csv: (c) => c.replace(/-202701上·/g, "-200001下·") }, /CSV memo prefix segment mismatch/],
      ["twin extra online booking for resale order", { chaos: (c) => { c.submittedOnlinePosts.push({ ts: baseMs + 900, carrierCode: "yunda", orderIds: [extResale], trackingNos: ["YT_EXTRA_RESALE"] }); } }, /expected exactly 2 submittedOnlinePosts/],
      ["twin missing outbound booking for return order", { chaos: (c) => { c.submittedOnlinePosts = c.submittedOnlinePosts.slice(0, 1); } }, /expected exactly 2 submittedOnlinePosts/],
      ["twin non-empty cancelledTrackingNos", { chaos: (c) => { c.cancelledTrackingNos = ["YD302"]; } }, /expected 0 cancelledTrackingNos/],
      ["resale order and cancelled package wrong SKU TZ-PAPA-01", { db: (db) => { db.collections.orders[2].skuCode = "TZ-PAPA-01"; db.collections.orderPackages[3].itemsSnapshot[0].skuCode = "TZ-PAPA-01"; } }, /resale order skuCode mismatch/],
      ["resale order and cancelled package wrong qty 2", { db: (db) => { db.collections.orders[2].qty = 2; db.collections.orderPackages[3].itemsSnapshot[0].qty = 2; } }, /resale order qty mismatch/],
      ["resale cancelled package snapshot wrong SKU only", { db: (db) => { db.collections.orderPackages[3].itemsSnapshot[0].skuCode = "TZ-PAPA-01"; } }, /resale dup package skuCode mismatch/],
      ["resale cancelled package snapshot wrong qty only", { db: (db) => { db.collections.orderPackages[3].itemsSnapshot[0].qty = 2; } }, /resale dup package qty mismatch/],
      ["step08 return_advance createdAt precedes externalSignMs (#360)", { s08: (s) => { s.collections.ledgerEntries.find((e) => e._id === "ret_adv:pkg_r").createdAt = signMs - 1000; } }, /step08: return_advance createdAt/],
      ["step08 refund createdAt mutated from final (#360)", { s08: (s) => { s.collections.refunds[0].createdAt = stationMs - 1; } }, /refund\.createdAt must remain immutable/],
      ["ret_bal.createdAt 1s before refund.resoldAt while still >= resale paidAt (#390)", { db: (db) => { db.collections.ledgerEntries.find((e) => e._id === "ret_bal:pkg_r").createdAt = resaleMs - 1000; } }, /return_resale_balance createdAt.*must equal refund\.resoldAt/],
      ["ret_bal.createdAt 1s after refund.resoldAt (#390)", { db: (db) => { db.collections.ledgerEntries.find((e) => e._id === "ret_bal:pkg_r").createdAt = resaleMs + 1000; } }, /return_resale_balance createdAt.*must equal refund\.resoldAt/],
      ["control accrue:pkg_c.createdAt precedes externalSignMs in step07 & final (#390)", { s07: (s) => { s.collections.ledgerEntries.find((e) => e._id === "accrue:pkg_c").createdAt = signMs - 1000; }, db: (db) => { db.collections.ledgerEntries.find((e) => e._id === "accrue:pkg_c").createdAt = signMs - 1000; } }, /D\+7|settleEligibleAt/],
      ["control accrue:pkg_c.createdAt 1s before D+7 settleEligibleAt in final (#390)", { s07: (s) => { s.collections.ledgerEntries.find((e) => e._id === "accrue:pkg_c").createdAt = signMs + 7 * 86_400_000 - 1000; }, db: (db) => { db.collections.ledgerEntries.find((e) => e._id === "accrue:pkg_c").createdAt = signMs + 7 * 86_400_000 - 1000; } }, /D\+7|settleEligibleAt/],
      ["step07 control accrue:pkg_c.createdAt precedes D+7 while final intact (#390)", { s07: (s) => { s.collections.ledgerEntries.find((e) => e._id === "accrue:pkg_c").createdAt = signMs - 1000; } }, /step07.*D\+7|settleEligibleAt/],
      ["step06 premature accrue:pkg_c before sign (#390)", { s06: (s) => { s.collections.ledgerEntries = [{ _id: "accrue:pkg_c", eventType: "pkg_accrue", bizId: "pkg_c", createdAt: pickedUpMs + 1000, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_c" }] }]; } }, /step06.*0 craft accrual/],
      ["control reviewDecisions.verdict mutated to reject while photoReview stays approved (#390)", { db: (db) => { db.collections.reviewDecisions.find((d) => d.reviewId === "rev_c").verdict = "reject"; } }, /reviewDecision\.verdict|verdict/],
      ["returnResaleBranch reviewDecisions.verdict mutated to reject while photoReview stays approved (#390)", { db: (db) => { db.collections.reviewDecisions.find((d) => d.reviewId === "rev_r").verdict = "reject"; } }, /reviewDecision\.verdict|verdict/],
      ["control reviewDecisions.verdict mutated to invalid string (#390)", { db: (db) => { db.collections.reviewDecisions.find((d) => d.reviewId === "rev_c").verdict = "bogus"; } }, /reviewDecision\.verdict|verdict/],
      ["returnResaleBranch reviewDecisions.reviewerId mutated to self weaver usr_r (#390)", { db: (db) => { db.collections.reviewDecisions.find((d) => d.reviewId === "rev_r").reviewerId = "usr_r"; } }, /reviewerId/],
      ["self-review via reviewers.boundUserId=usr_c (#390 interrogate)", { db: (db) => { db.collections.reviewers[0].boundUserId = "usr_c"; } }, /boundUserId/],
      ["self-review via photoReview.claimedBy=usr_r (#390 interrogate)", { db: (db) => { db.collections.photoReviews[1].claimedBy = "usr_r"; } }, /claimedBy/],
      ["step08 control accrue:pkg_c tampered to pre-D+7 (#390 interrogate)", { s08: (s) => { s.collections.ledgerEntries.find((e) => e._id === "accrue:pkg_c").createdAt = signMs - 1000; } }, /step08: control accrue entry diverged/],
      ["step06 pre-sign craft accrual via alt _id & EXP_CRAFT_COST line (#390 interrogate)", { s06: (s) => { s.collections.ledgerEntries = [{ _id: "early:pkg_c", eventType: "other", bizId: "pkg_c", createdAt: pickedUpMs + 1000, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_c" }] }]; } }, /step06: expected 0 craft accrual/],
      ["step07 decoy pre-D+7 accrue:pkg_c:early alongside real accrue:pkg_c (#390 interrogate)", { s07: (s) => { s.collections.ledgerEntries.push({ _id: "accrue:pkg_c:early", eventType: "pkg_accrue", bizId: "pkg_c", createdAt: signMs - 1000, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_c" }] }); } }, /step07: control must have exactly 1 craft accrual/],
      ["decoy second settlementPolicy config doc (#390 interrogate)", { db: (db) => { db.collections.config.push({ _id: "settlementPolicy", value: { douyinReturnAdvanceBp: 5000 } }, { _id: "settlementPolicy", value: { douyinReturnAdvanceBp: 9000 } }); } }, /expected <= 1 settlementPolicy/],
      ["decoy refund doc on control order in final (#390 interrogate)", { db: (db) => { db.collections.refunds.push({ _id: "ref_ctrl_fake", orderId: "ord_c", packageId: "pkg_c", status: "succeeded", amountFen: 5800 }); } }, /control branch must have 0 refund/],
      ["decoy duplicate settlementBatch sharing batchId (#390 interrogate)", { db: (db) => { db.collections.settlementBatches.push({ _id: batchId, status: "voided", totalAmountFen: 1, items: [] }); } }, /Expected exactly 1 settlement batch/],
      ["ret_adv & refund.createdAt backdated before step07 D+7 freeze (#390 interrogate)", { s08: (s) => { s.collections.refunds[0].createdAt = aftersaleReqMs; s.collections.ledgerEntries.find((e) => e._id === "ret_adv:pkg_r").createdAt = aftersaleReqMs; }, db: (db) => { db.collections.refunds[0].createdAt = aftersaleReqMs; db.collections.ledgerEntries.find((e) => e._id === "ret_adv:pkg_r").createdAt = aftersaleReqMs; } }, /must be >= step07 D\+7/],
      ["step08 refund prematurely carries resoldAt (#390 interrogate)", { s08: (s) => { s.collections.refunds[0].resoldAt = resaleMs; } }, /refund\.resoldAt must be undefined before resale/],
      ["string batch.paidAt & payout.createdAt bypassing numeric timestamp check (#390 interrogate)", { db: (db) => { db.collections.settlementBatches[0].paidAt = String(batchPaidAt); db.collections.settlementBatches[0].items[1].paidAt = String(batchPaidAt); db.collections.settlementBatches[0].items[2].paidAt = String(batchPaidAt); db.collections.ledgerEntries.find((e) => e._id === `payout:${batchId}:usr_c`).createdAt = String(batchPaidAt); db.collections.ledgerEntries.find((e) => e._id === `payout:${batchId}:usr_r`).createdAt = String(batchPaidAt); } }, /positive safe-integer epoch timestamp/],
      ["control final order skuCode tampered to TZ-PAPA-01 (#390 interrogate)", { db: (db) => { db.collections.orders[0].skuCode = "TZ-PAPA-01"; } }, /control final: order\.skuCode mismatch/],
    ];

    for (const [label, mut, pattern] of mutations) {
      writeFixture(mut);
      const sum = makeBaseSummary();
      if (mut.sum) mut.sum(sum);
      assert.throws(() => validateP1ReturnResaleArtifacts({ runDir: tmpRun, summary: sum }), pattern, `Expected mutation "${label}" to fail`);
    }

    writeFixture({
      s08: (s) => {
        s.collections.weaverStock.push({ _id: "stock_seed_1", weaverId: "usr_w_live_01", skuCode: "TZ-SASA-01", availableQty: 3, items: [{ sourcePkgId: "pkg_ready_seed_01" }] });
        s.collections.config[0].value.excessStock = { weaverExcessQty: 3, returnStationQty: 1, totalQty: 4 };
      },
      db: (db) => {
        db.collections.weaverStock.push({ _id: "stock_seed_1", weaverId: "usr_w_live_01", skuCode: "TZ-SASA-01", availableQty: 3, items: [{ sourcePkgId: "pkg_ready_seed_01" }] });
        db.collections.config[0].value.excessStock = { weaverExcessQty: 3, returnStationQty: 0, totalQty: 3 };
        db.collections.tickets.push({ _id: "tkt_watch_aftersale_signed_return_pending_pkg_r", relatedId: "pkg_r", status: "resolved" });
      },
    });
    const seedOkRes = validateP1ReturnResaleArtifacts({ runDir: tmpRun, summary: makeBaseSummary() });
    assert.equal(seedOkRes.financialSummary.settledPaidFen, 5600);
  } finally {
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

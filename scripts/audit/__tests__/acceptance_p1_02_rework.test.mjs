import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateP1ReworkArtifacts } from "../../acceptance/p1ReworkValidators.ts";
import { makeSolidPng } from "../../acceptance/redaction.ts";

test("P1-02-rework dedicated validator accepts valid 3-order bundle and rejects >=10 domain mutations", () => {
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-accept-p102-"));
  try {
    const extCtrl = "6926123387248621581";
    const extRew = "6926123387248621582";
    const extDup = "6926123387248621583";
    const batchId = "batch_20270114";
    const baseMs = 1798720000000;
    const signMs = baseMs + 3_600_000;
    const reconcileMs = signMs + 360_000;
    const batchCreatedAt = baseMs + 14 * 86_400_000;
    const reconciledAt = batchCreatedAt + 60_000;
    const batchPaidAt = reconciledAt + 60_000;

    const specs = [
      { key: "control", ext: extCtrl, ord: "ord_c", pkg: "pkg_c", w: "usr_c", no: "ZJ26601", name: "织甲", bag: "BAG-C1", trk: "YD101", cardLast4: "7761" },
      { key: "rejectReworkBranch", ext: extRew, ord: "ord_r", pkg: "pkg_r", w: "usr_r", no: "ZJ26602", name: "织乙", bag: "BAG-R1", trk: "YD102", cardLast4: "7762" },
      { key: "duplicatePhotoBranch", ext: extDup, ord: "ord_d", pkg: "pkg_d", w: "usr_d", no: "ZJ26603", name: "织丙", bag: "BAG-D1", trk: "YD103", cardLast4: "7763" },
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
        ...specs.flatMap((s) => [
          {
            _id: `accrue_yarn:${s.pkg}`,
            eventType: "yarn_accrue_ship",
            bizId: s.pkg,
            createdAt: baseMs + 1000,
            lines: [
              { accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 },
              { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: s.w },
            ],
          },
          {
            _id: `ship_fee:${s.pkg}`,
            eventType: "ship_fee",
            bizId: s.pkg,
            createdAt: baseMs + 1100,
            lines: [
              { accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 },
              { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 },
            ],
          },
          {
            _id: `accrue:${s.pkg}`,
            eventType: "craft_accrue",
            bizId: s.pkg,
            createdAt: baseMs + 8 * 86_400_000,
            lines: [
              { accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 },
              { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: s.w },
            ],
          },
          {
            _id: `payout:${batchId}:${s.w}`,
            eventType: "payout",
            bizId: batchId,
            settlementBatchId: batchId,
            payeeId: s.w,
            createdAt: batchPaidAt,
            lines: [
              { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 2800, creditFen: 0, subAccountId: s.w },
              { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 2800 },
            ],
          },
        ]),
      ];

      return {
        collections: {
          orders: specs.map((s) => ({ _id: s.ord, externalOrderId: s.ext, totalPaidFen: 5800, status: "fulfilled" })),
          orderPackages: [
            { _id: "pkg_seed", status: "settled_ready", assignedWeaverId: "usr_w_live_01" },
            ...specs.map((s) => ({
              _id: s.pkg,
              externalOrderIds: [s.ext],
              status: "settled",
              assignedWeaverId: s.w,
              reviewMode: "required",
              signedAt: signMs,
              settleEligibleAt: signMs + 7 * 86_400_000,
              settledBatchId: batchId,
            })),
          ],
          reviewers: [
            { _id: "revacc_rev_01", username: "rev_01", displayName: "盲审员01", status: "active" },
          ],
          photoReviews: [
            {
              _id: "rev_ctrl_1",
              scene: "shipment_qc",
              targetId: "pkg_c",
              weaverId: "usr_c",
              status: "approved",
              duplicateFlag: false,
              verdict: "exquisite",
              finalDecisionBy: "revacc_rev_01",
              photoSlots: { frontOnScaleCard: "cloud://c/f1.png", sidePlumpness: "cloud://c/s1.png" },
              photoFileIds: ["cloud://c/f1.png", "cloud://c/s1.png"],
              imageHashes: ["h_ctrl_f", "h_ctrl_s"],
              createdAt: baseMs + 100,
              decidedAt: baseMs + 200,
            },
            {
              _id: "rev_rew_1",
              scene: "shipment_qc",
              targetId: "pkg_r",
              weaverId: "usr_r",
              status: "rejected",
              duplicateFlag: false,
              verdict: "reject",
              rejectPartTags: ["五官歪斜", "瘪塌露棉"],
              rejectReason: "五官歪斜、瘪塌露棉",
              finalDecisionBy: "revacc_rev_01",
              photoSlots: { frontOnScaleCard: "cloud://r/f1.png", sidePlumpness: "cloud://r/s1.png" },
              photoFileIds: ["cloud://r/f1.png", "cloud://r/s1.png"],
              imageHashes: ["h_rew1_f", "h_rew1_s"],
              createdAt: baseMs + 110,
              decidedAt: baseMs + 210,
            },
            {
              _id: "rev_rew_2",
              scene: "shipment_qc",
              targetId: "pkg_r",
              weaverId: "usr_r",
              status: "approved",
              duplicateFlag: false,
              verdict: "pass",
              finalDecisionBy: "revacc_rev_01",
              photoSlots: { frontOnScaleCard: "cloud://r/f2.png", sidePlumpness: "cloud://r/s2.png" },
              photoFileIds: ["cloud://r/f2.png", "cloud://r/s2.png"],
              imageHashes: ["h_rew2_f", "h_rew2_s"],
              createdAt: baseMs + 310,
              decidedAt: baseMs + 410,
            },
            {
              _id: "rev_dup_1",
              scene: "shipment_qc",
              targetId: "pkg_d",
              weaverId: "usr_d",
              status: "rejected",
              duplicateFlag: true,
              rejectPartTags: ["重拍照片"],
              rejectReason: "照片模糊或角度不全，请补拍清晰正面+侧面成品照",
              finalDecisionBy: "usr_admin_p102",
              photoSlots: { frontOnScaleCard: "cloud://d/f1.png", sidePlumpness: "cloud://d/s1.png" },
              photoFileIds: ["cloud://d/f1.png", "cloud://d/s1.png"],
              imageHashes: ["h_ctrl_f", "h_dup1_s"],
              createdAt: baseMs + 120,
              decidedAt: baseMs + 220,
            },
            {
              _id: "rev_dup_2",
              scene: "shipment_qc",
              targetId: "pkg_d",
              weaverId: "usr_d",
              status: "approved",
              duplicateFlag: false,
              verdict: "exquisite",
              finalDecisionBy: "revacc_rev_01",
              photoSlots: { frontOnScaleCard: "cloud://d/f2.png", sidePlumpness: "cloud://d/s2.png" },
              photoFileIds: ["cloud://d/f2.png", "cloud://d/s2.png"],
              imageHashes: ["h_dup2_f", "h_dup2_s"],
              createdAt: baseMs + 320,
              decidedAt: baseMs + 420,
            },
          ],
          reviewDecisions: [
            { _id: "dec_ctrl_1", reviewId: "rev_ctrl_1", reviewerId: "revacc_rev_01", verdict: "exquisite", createdAt: baseMs + 200 },
            { _id: "dec_rew_1", reviewId: "rev_rew_1", reviewerId: "revacc_rev_01", verdict: "reject", createdAt: baseMs + 210 },
            { _id: "dec_rew_2", reviewId: "rev_rew_2", reviewerId: "revacc_rev_01", verdict: "pass", createdAt: baseMs + 410 },
            { _id: "dec_dup_2", reviewId: "rev_dup_2", reviewerId: "revacc_rev_01", verdict: "exquisite", createdAt: baseMs + 420 },
          ],
          tickets: [
            { _id: "tkt_qc_dup_rev_dup_1", relatedId: "pkg_d", status: "resolved", createdAt: baseMs + 120, updatedAt: baseMs + 220 },
          ],
          bagStickers: specs.map((s) => ({ _id: `bs_${s.bag}`, code: s.bag, weaverId: s.w, status: "bound", boundPackageId: s.pkg })),
          shipments: specs.map((s) => ({ _id: `ship_${s.pkg}`, packageId: s.pkg, trackingNo: s.trk, status: "signed", labelVerifiedAt: baseMs + 900, shippingCostFen: 350 })),
          users: [
            { _id: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", bankCardLast4: "8821", creditScore: 120, completedOrderCount: 0 },
            ...specs.map((s) => ({ _id: s.w, weaverNo: s.no, realName: s.name, bankCardLast4: s.cardLast4, creditScore: 100, completedOrderCount: 1 })),
          ],
          weaverAccounts: [
            { _id: "wa_seed", userId: "usr_w_live_01", payableBalanceFen: 6000, yarnPoolBalanceFen: 0 },
            ...specs.map((s) => ({ _id: `wa_${s.w}`, userId: s.w, payableBalanceFen: 0, yarnPoolBalanceFen: 400 })),
          ],
          settlementBatches: [{
            _id: batchId,
            status: "paid",
            createdAt: batchCreatedAt,
            paidAt: batchPaidAt,
            totalAmountFen: 14400,
            items: [
              { weaverId: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", amountFen: 6000, packageIds: ["pkg_seed"], status: "failed" },
              ...specs.map((s) => ({ weaverId: s.w, weaverNo: s.no, realName: s.name, amountFen: 2800, packageIds: [s.pkg], status: "paid", paidAt: batchPaidAt })),
            ],
          }],
          ledgerEntries,
          auditLog: [
            { _id: "aud_arb_dup_1", actorUserId: "usr_admin_p102", action: "arbitratePhotoReview", targetId: "rev_dup_1", summary: "10秒仲裁审照单 rev_dup_1 -> rejected", createdAt: baseMs + 220 },
            { _id: "aud_1", actorUserId: "usr_admin_p102", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 3 单", createdAt: reconcileMs },
          ],
        },
      };
    };

    const makeBaseStep09 = (finalDb) => {
      const step09 = structuredClone(finalDb);
      step09.collections.settlementBatches = [];
      step09.collections.ledgerEntries = step09.collections.ledgerEntries.filter((e) => e.eventType !== "payout");
      step09.collections.orderPackages = step09.collections.orderPackages.map((p) => {
        if (specs.some((s) => s.pkg === p._id)) {
          const next = { ...p, status: "settled_ready" };
          delete next.settledBatchId;
          return next;
        }
        return p;
      });
      step09.collections.weaverAccounts = step09.collections.weaverAccounts.map((a) =>
        specs.some((s) => s.w === a.userId) ? { ...a, payableBalanceFen: 2800 } : a,
      );
      return step09;
    };

    const makeBaseStep10 = (finalDb) => {
      const step10 = structuredClone(finalDb);
      step10.collections.settlementBatches = [];
      step10.collections.ledgerEntries = step10.collections.ledgerEntries.filter(
        (e) => e.eventType !== "payout" && !specs.some((s) => e._id === `accrue:${s.pkg}`),
      );
      step10.collections.orderPackages = step10.collections.orderPackages.map((p) => {
        if (specs.some((s) => s.pkg === p._id)) {
          const next = { ...p, status: "shipped" };
          delete next.signedAt;
          delete next.settleEligibleAt;
          delete next.settledBatchId;
          return next;
        }
        return p;
      });
      step10.collections.shipments = step10.collections.shipments.map((sh) => ({ ...sh, status: "in_transit" }));
      return step10;
    };

    const makeBaseTwinChaos = () => ({
      submittedOnlinePosts: specs.map((s, idx) => ({
        ts: baseMs + 800 + idx * 10,
        carrierCode: "yunda",
        addressUserName: `D1-${s.no}-${s.name}`,
        orderIds: [s.ext],
        trackingNos: [s.trk],
      })),
      cancelledTrackingNos: [],
      auditLog: specs.map((s, idx) => ({
        ts: baseMs + 800 + idx * 10,
        method: "POST",
        pathname: "/api/order/create_online_send_track_nos_and_deliver_goods",
        query: "",
        status: 200,
        note: `booked=${s.trk}`,
      })),
    });

    const makeBaseSummary = () => ({
      ok: true,
      externalOrderId: extCtrl,
      allowedOrderIds: [extCtrl, extRew, extDup],
      chain: { settlementBatchId: batchId, returnedPayeeWeaverId: "usr_w_live_01", returnedPayeeRetainedFen: 6000 },
      branches: {
        control: { externalOrderId: extCtrl, orderId: "ord_c", packageId: "pkg_c", fulfillWeaverId: "usr_c", initialReviewId: "rev_ctrl_1", bagCode: "BAG-C1", trackingNo: "YD101" },
        rejectReworkBranch: { externalOrderId: extRew, orderId: "ord_r", packageId: "pkg_r", fulfillWeaverId: "usr_r", initialReviewId: "rev_rew_1", reworkReviewId: "rev_rew_2", bagCode: "BAG-R1", trackingNo: "YD102" },
        duplicatePhotoBranch: { externalOrderId: extDup, orderId: "ord_d", packageId: "pkg_d", fulfillWeaverId: "usr_d", initialReviewId: "rev_dup_1", reworkReviewId: "rev_dup_2", bagCode: "BAG-D1", trackingNo: "YD103" },
      },
      reworkChecks: { weaverWorkRejectBannerVerified: true, weaverSubmitRejectStateVerified: true },
      duplicateChecks: { blindQueueExcludedNeedsAdmin: true, weaverManualCheckUiVerified: true, emptyRejectArbitrationCode: "VALIDATION_ERROR", adminRetakeToastVerified: true },
      todoClearanceChecks: { adminOverviewEscalatedReviewsCount: 0, adminOverviewOpenQcTicketsCount: 0, adminInboxPendingQcCardsCount: 0 },
      clockChecks: { clockSamplingDeltaMs: 90, externalSignMs: signMs, reconcileNowMs: reconcileMs },
      previewAudit: { spy: { isMocked: false, callCount: 2, successCount: 2, failCount: 0, calls: [{ current: "http://127.0.0.1/f.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }, { current: "http://127.0.0.1/s.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }] } },
      modalAudit: { isMocked: false, callCount: 2, confirmCount: 2, cancelCount: 0, titles: ["退出审核", "退出审核"] },
      dailyReconcile: { ok: true, failedCount: 0, mismatchCount: 0, settledReadyCount: 0, reconciledWeavers: 4, mismatches: [] },
      consoleProbesVerified: ["[P102_PROBE_1]", "[P102_PROBE_2]"],
    });

    const writeFixture = (dbMut, step06Mut, extra = {}) => {
      const db = makeBaseDb();
      if (dbMut) dbMut(db);
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-final.json"), JSON.stringify(db), "utf8");
      const step06 = {
        collections: {
          photoReviews: structuredClone(db.collections.photoReviews),
          tickets: structuredClone(db.collections.tickets),
          orderPackages: specs.map((s) => ({ _id: s.pkg, status: "ready_to_ship" })),
        },
      };
      if (step06Mut) step06Mut(step06);
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step06-post-ship-todos.json"), JSON.stringify(step06), "utf8");
      const step09Path = path.join(tmpRun, "db-snapshot-step09-d7-accrued.json");
      if (extra.omitStep09) {
        fs.rmSync(step09Path, { force: true });
      } else {
        const step09 = makeBaseStep09(db);
        if (extra.step09Mut) extra.step09Mut(step09);
        fs.writeFileSync(step09Path, JSON.stringify(step09), "utf8");
      }
      const step10 = makeBaseStep10(db);
      if (extra.step10Mut) extra.step10Mut(step10);
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step10-unsign-control.json"), JSON.stringify(step10), "utf8");
      const twinChaos = makeBaseTwinChaos();
      if (extra.twinMut) extra.twinMut(twinChaos);
      fs.writeFileSync(path.join(tmpRun, "twin-chaos-state-final.json"), JSON.stringify(twinChaos), "utf8");
      const csvLines = [
        "收款户名,收款银行账号,金额(元),备注(附订单台账批次)",
        `林织巧,621483******8821,60.00,WV-JZH-001-202701上·无限天真委托加工费·${batchId}·共1包`,
        ...specs.map((s) => `${s.name},621483******${s.cardLast4},28.00,${s.no}-202701上·无限天真委托加工费·${batchId}·共1包`),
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
      const bankReceipt = {
        batchId,
        exportedTotalFen: 14400,
        batchCreatedAtUtcMs: batchCreatedAt,
        reconciledAtUtcMs: reconciledAt,
        receipts: [
          { weaverId: "usr_w_live_01", payeeName: "林织巧", cardNoOrMask: "621483******8821", amountFen: 6000, status: "RETURNED", returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET" },
          ...specs.map((s, idx) => ({ weaverId: s.w, payeeName: s.name, cardNoOrMask: `621483******${s.cardLast4}`, amountFen: 2800, status: "SUCCESS", bankTxnNo: `CMB202701140${idx + 1}` })),
        ],
      };
      if (extra.receiptMut) extra.receiptMut(bankReceipt);
      fs.writeFileSync(path.join(tmpRun, "bank-return-receipt-redacted.json"), JSON.stringify(bankReceipt), "utf8");
      fs.writeFileSync(path.join(tmpRun, "mp-console.log"), "[P102_PROBE_1]\n[P102_PROBE_2]\n", "utf8");
      fs.writeFileSync(path.join(tmpRun, "08a-step03-reviewer-card.jpg"), Buffer.concat([makeSolidPng(20, 20, [10, 20, 30]), Buffer.alloc(600, 1)]));
      fs.writeFileSync(path.join(tmpRun, "08b-step03-preview-front.jpg"), Buffer.concat([makeSolidPng(22, 22, [40, 50, 60]), Buffer.alloc(600, 2)]));
      fs.writeFileSync(path.join(tmpRun, "08c-step03-preview-side.jpg"), Buffer.concat([makeSolidPng(24, 24, [70, 80, 90]), Buffer.alloc(600, 3)]));
    };

    writeFixture();
    const okRes = validateP1ReworkArtifacts({ runDir: tmpRun, summary: makeBaseSummary() });
    assert.equal(okRes.financialSummary.orderPaidFen, 17400);
    assert.equal(okRes.financialSummary.yarnAccrualFen, 1200);
    assert.equal(okRes.financialSummary.freightNetFen, 1050);
    assert.equal(okRes.financialSummary.craftFeeFen, 8400);
    assert.equal(okRes.financialSummary.settledPaidFen, 8400);
    assert.equal(okRes.financialSummary.ledgerTotalDebitFen, okRes.financialSummary.ledgerTotalCreditFen);
    assert.ok(okRes.checksPassed.includes("p1_02_step09_d7_accrual_verified"), "Expected dedicated Step 9 proof check in checksPassed");
    assert.ok(okRes.checksPassed.includes("p1_02_twin_unique_online_bookings"), "Expected Twin unique online booking proof check in checksPassed");

    const mutations = [
      ["rework rev1 missing rejectPartTags", (db) => { db.collections.photoReviews[1].rejectPartTags = []; }, undefined, undefined, undefined, /rejectPartTags/],
      ["rework rev2 reused rev1 imageHash", (db) => { db.collections.photoReviews[2].imageHashes = ["h_rew1_f", "h_rew2_s"]; }, undefined, undefined, undefined, /disjoint/],
      ["duplicate rev1 duplicateFlag false", (db) => { db.collections.photoReviews[3].duplicateFlag = false; }, undefined, undefined, undefined, /duplicateFlag === true/],
      ["duplicate rev1 has blind reviewDecision", (db) => { db.collections.reviewDecisions.push({ _id: "dec_bad", reviewId: "rev_dup_1", reviewerId: "revacc_rev_01", verdict: "reject" }); }, undefined, undefined, undefined, /0 blind reviewDecisions/],
      ["duplicate rev1 decider is blind reviewer", (db) => { db.collections.photoReviews[3].finalDecisionBy = "revacc_rev_01"; }, undefined, undefined, undefined, /admin operator/],
      ["duplicate alert ticket still open", (db) => { db.collections.tickets[0].status = "open"; }, undefined, undefined, undefined, /must be resolved/],
      ["step06 snapshot has stale open QC ticket", undefined, (s6) => { s6.collections.tickets = [{ _id: "tkt_qc_sla_extra", status: "open" }]; }, undefined, undefined, /0 open\/in_progress QC tickets/],
      ["duplicate rev1 hashes never collided", (db) => { db.collections.photoReviews[3].imageHashes = ["h_unique_a", "h_unique_b"]; }, undefined, undefined, undefined, /cross-package/i],
      ["emptyRejectArbitrationCode not VALIDATION_ERROR", undefined, undefined, (s) => { s.duplicateChecks.emptyRejectArbitrationCode = "OK"; }, undefined, /VALIDATION_ERROR/],
      ["modalAudit only 1 call instead of 2", undefined, undefined, (s) => { s.modalAudit = { isMocked: false, callCount: 1, confirmCount: 1, cancelCount: 0, titles: ["退出审核"] }; }, undefined, /Expected 2 real wx\.showModal/],
      ["adminOverviewOpenQcTicketsCount non-zero", undefined, undefined, (s) => { s.todoClearanceChecks.adminOverviewOpenQcTicketsCount = 1; }, undefined, /adminOverviewOpenQcTicketsCount must be 0/],
      ["dup rev2 decision verdict mutated to reject (#360)", (db) => { db.collections.reviewDecisions.find((d) => d.reviewId === "rev_dup_2").verdict = "reject"; }, undefined, undefined, undefined, /verdict must be pass or exquisite/],
      ["rework rev2 finalDecisionBy mutated to admin (#360)", (db) => { db.collections.photoReviews.find((r) => r._id === "rev_rew_2").finalDecisionBy = "usr_admin_local"; }, undefined, undefined, undefined, /rev2 expected blind reviewer revacc_rev_01/],
      ["dup rev2 reuses rework rev2 imageHashes (#360)", (db) => { db.collections.photoReviews.find((r) => r._id === "rev_dup_2").imageHashes = ["h_rew2_f", "h_rew2_s"]; }, undefined, undefined, undefined, /disjoint/],
      ["returned seed package marked settled (#360)", (db) => { db.collections.orderPackages[0].status = "settled"; db.collections.orderPackages[0].settledBatchId = batchId; }, undefined, undefined, undefined, /must stay settled_ready/],
      ["dup rev1 intra-submission self-duplicate masquerading as cross-order duplicate (#389)", (db) => { db.collections.photoReviews.find((r) => r._id === "rev_dup_1").imageHashes = ["h_dup1_s", "h_dup1_s"]; }, undefined, undefined, undefined, /distinct|cross-package/i],
      ["dup rev1 missing arbitratePhotoReview audit log (#389)", (db) => { db.collections.auditLog = db.collections.auditLog.filter((a) => a.action !== "arbitratePhotoReview"); }, undefined, undefined, undefined, /arbitratePhotoReview/],
      ["dup rev1 finalDecisionBy set to system_pkg_cancelled (#389)", (db) => { db.collections.photoReviews.find((r) => r._id === "rev_dup_1").finalDecisionBy = "system_pkg_cancelled"; }, undefined, undefined, undefined, /admin operator|system_/i],
      ["dup rev1 finalDecisionBy set to branch fulfillWeaverId (#389)", (db) => { db.collections.photoReviews.find((r) => r._id === "rev_dup_1").finalDecisionBy = "usr_d"; }, undefined, undefined, undefined, /admin operator|weaver|actorUserId/i],
      ["dup rev1 finalDecisionBy mismatches arbitratePhotoReview actorUserId (#389)", (db) => { db.collections.auditLog.find((a) => a.action === "arbitratePhotoReview").actorUserId = "usr_admin_other"; }, undefined, undefined, undefined, /actorUserId|arbitratePhotoReview/],
      ["rework rev2 photoSlots reverted to rev1 old photos while photoFileIds/imageHashes are fresh (#389)", (db) => { db.collections.photoReviews.find((r) => r._id === "rev_rew_2").photoSlots = { frontOnScaleCard: "cloud://r/f1.png", sidePlumpness: "cloud://r/s1.png" }; }, undefined, undefined, undefined, /photoSlots/],
      ["dup rev2 photoSlots reverted to rev1 old photos while photoFileIds/imageHashes are fresh (#389)", (db) => { db.collections.photoReviews.find((r) => r._id === "rev_dup_2").photoSlots = { frontOnScaleCard: "cloud://d/f1.png", sidePlumpness: "cloud://d/s1.png" }; }, undefined, undefined, undefined, /photoSlots/],
      ["rework rev1 & rev2 weaverId pointed to control weaver (#389)", (db) => { for (const id of ["rev_rew_1", "rev_rew_2"]) db.collections.photoReviews.find((r) => r._id === id).weaverId = "usr_c"; }, undefined, undefined, undefined, /weaverId/],
      ["dup rev1 & rev2 weaverId pointed to control weaver (#389)", (db) => { for (const id of ["rev_dup_1", "rev_dup_2"]) db.collections.photoReviews.find((r) => r._id === id).weaverId = "usr_c"; }, undefined, undefined, undefined, /weaverId/],
      ["step09 only tkt_qc_dup_ reopened while step06 and final stay resolved (#389)", undefined, undefined, undefined, { step09Mut: (s9) => { s9.collections.tickets[0].status = "open"; } }, /tkt_qc_dup_|open\/in_progress QC tickets|resolved/],
      ["missing db-snapshot-step09-d7-accrued.json must fail without soft skip (#389)", undefined, undefined, undefined, { omitStep09: true }, /db-snapshot-step09-d7-accrued\.json/],
      ["twin submittedOnlinePosts adds uncancelled duplicate booking for control order (#389)", undefined, undefined, undefined, { twinMut: (tw) => { tw.submittedOnlinePosts.push({ ts: baseMs + 950, carrierCode: "yunda", addressUserName: "织甲", orderIds: [extCtrl], trackingNos: ["YD999"] }); } }, /submittedOnlinePosts/],
      ["step09 rework accrue_craft balanced at 1 fen instead of 2800 while account & final stay 2800 (#389)", undefined, undefined, undefined, { step09Mut: (s9) => { const e = s9.collections.ledgerEntries.find((x) => x._id === "accrue:pkg_r"); e.lines[0].debitFen = 1; e.lines[1].creditFen = 1; } }, /ledger lines mismatch on accrue:pkg_r|2800/],
      ["control accrue_craft createdAt earlier than signMs / D+7 in step09 and final (#389)", (db) => { db.collections.ledgerEntries.find((x) => x._id === "accrue:pkg_c").createdAt = signMs - 1000; }, undefined, undefined, undefined, /settleEligibleAt|D\+7|createdAt/],
      ["step09 only control accrue_craft createdAt earlier than D+7 (#389)", undefined, undefined, undefined, { step09Mut: (s9) => { s9.collections.ledgerEntries.find((x) => x._id === "accrue:pkg_c").createdAt = signMs - 1000; } }, /settleEligibleAt|D\+7|createdAt/],
      ["dup rev1 decoy non-shipment_qc same-weaver null-createdAt collision (#389 interrogate)", (db) => {
        db.collections.photoReviews.find((r) => r._id === "rev_dup_1").imageHashes = ["h_decoy", "h_dup1_s"];
        db.collections.photoReviews.push({ _id: "rev_decoy", scene: "funnel_portfolio", weaverId: "usr_d", status: "approved", imageHashes: ["h_decoy"], createdAt: null });
      }, undefined, undefined, undefined, /cross-package/i],
      ["rework rev1 reuses control photos with duplicateFlag=false (#389 interrogate)", (db) => {
        const r1 = db.collections.photoReviews.find((r) => r._id === "rev_rew_1");
        r1.photoSlots = { frontOnScaleCard: "cloud://c/f1.png", sidePlumpness: "cloud://c/s1.png" };
        r1.photoFileIds = ["cloud://c/f1.png", "cloud://c/s1.png"];
        r1.imageHashes = ["h_ctrl_f", "h_ctrl_s"];
      }, undefined, undefined, undefined, /disjoint/],
      ["corrupted photoFileIds / imageHashes with blank or non-string entries (#389 interrogate)", (db) => {
        db.collections.photoReviews.find((r) => r._id === "rev_ctrl_1").imageHashes = ["h_ctrl_f", "h_ctrl_s", "", null];
      }, undefined, undefined, undefined, /must be a non-empty trimmed string|must be a string/],
      ["non-branch weaver acts as dupRev1 admin arbiter (#389 interrogate)", (db) => {
        db.collections.photoReviews.find((r) => r._id === "rev_dup_1").finalDecisionBy = "usr_w_live_01";
        db.collections.auditLog.find((a) => a.action === "arbitratePhotoReview").actorUserId = "usr_w_live_01";
      }, undefined, undefined, undefined, /cannot be a weaver or blind reviewer/],
      ["empty reviewers collection disables blind reviewer check (#389 interrogate)", (db) => { db.collections.reviewers = []; }, undefined, undefined, undefined, /Expected 1 active reviewer account/],
      ["claimedBy set to reviewer account bound to branch weaver (#389 interrogate)", (db) => {
        db.collections.reviewers.push({ _id: "revacc_bound", username: "rev_bound", status: "active", boundUserId: "usr_c" });
        db.collections.photoReviews.find((r) => r._id === "rev_ctrl_1").claimedBy = "revacc_bound";
      }, undefined, undefined, undefined, /Self-review forbidden/],
      ["forged arbitratePhotoReview summary with uppercase APPROVED or wrong reviewId (#389 interrogate)", (db) => {
        db.collections.auditLog.find((a) => a.action === "arbitratePhotoReview").summary = "10秒仲裁审照单 rev_other -> APPROVED (not rejected)";
      }, undefined, undefined, undefined, /summary must prove rejection/],
      ["dupRev1 verdict mutated to exquisite while rejected (#389 interrogate)", (db) => { db.collections.photoReviews.find((r) => r._id === "rev_dup_1").verdict = "exquisite"; }, undefined, undefined, undefined, /verdict must be undefined or reject/],
      ["step10 empty tickets hides stale needs_admin photoReview (#389 interrogate)", undefined, undefined, undefined, { step10Mut: (s10) => { s10.collections.tickets = []; s10.collections.photoReviews.find((r) => r._id === "rev_dup_1").status = "needs_admin"; } }, /0 pending\/needs_admin photoReviews/],
      ["step09 contradicts final photoReviews & auditLog (#389 interrogate)", undefined, undefined, undefined, { step09Mut: (s9) => { s9.collections.photoReviews.find((r) => r._id === "rev_rew_2").weaverId = "usr_c"; } }, /diverge from final snapshot/],
      ["step09 extra ship_fee + disguised premature bank payout (#389 interrogate)", undefined, undefined, undefined, { step09Mut: (s9) => {
        s9.collections.ledgerEntries.push(
          { _id: "disburse:usr_c", eventType: "bank_transfer", bizId: "early_pay", payeeId: "usr_c", createdAt: baseMs + 8 * 86_400_000, lines: [{ accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 2800, creditFen: 0, subAccountId: "usr_c" }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 2800 }] },
        );
      } }, /0 payout\/disbursement ledger entries/],
      ["step09 forged order totalPaidFen != 5800 (#389 interrogate)", undefined, undefined, undefined, { step09Mut: (s9) => { s9.collections.orders[0].totalPaidFen = 1; } }, /order\.totalPaidFen/],
      ["twin non-array cancelledTrackingNos (#389 interrogate)", undefined, undefined, undefined, { twinMut: (tw) => { tw.cancelledTrackingNos = "YD101"; } }, /missing cancelledTrackingNos array/],
      ["twin empty auditLog skipped (#389 interrogate)", undefined, undefined, undefined, { twinMut: (tw) => { tw.auditLog = []; } }, /missing non-empty auditLog array/],
      ["twin cancel_online_send_track_nos audit present (#389 interrogate)", undefined, undefined, undefined, { twinMut: (tw) => { tw.auditLog.push({ ts: baseMs + 950, method: "POST", pathname: "/api/order/cancel_online_send_track_nos", query: "", status: 200 }); } }, /0 cancel_online_send_track_nos audits/],
      ["twin submittedOnlinePosts bogus carrierCode or negative ts (#389 interrogate)", undefined, undefined, undefined, { twinMut: (tw) => { tw.submittedOnlinePosts[0].carrierCode = "bogus"; } }, /unexpected carrierCode/],
      ["summary.chain omits returnedPayeeWeaverId instead of silent default (#389 interrogate)", undefined, undefined, (s) => { delete s.chain.returnedPayeeWeaverId; }, undefined, /returnedPayeeWeaverId must be a string/],
      ["summary.chain string returnedPayeeRetainedFen rejected (#389 interrogate)", undefined, undefined, (s) => { s.chain.returnedPayeeRetainedFen = "6000"; }, undefined, /returnedPayeeRetainedFen/],
      ["final payout.createdAt forged to 1970 (#389 interrogate)", (db) => { db.collections.ledgerEntries.find((e) => e._id === `payout:${batchId}:usr_c`).createdAt = 1; }, undefined, undefined, undefined, /final payout\.createdAt/],
      ["final shipment.labelVerifiedAt forged before finalReview.decidedAt (#389 interrogate)", (db) => { db.collections.shipments[0].labelVerifiedAt = 1; }, undefined, undefined, undefined, /labelVerifiedAt/],
      ["final settlementBatch.paidAt string coerced (#389 interrogate)", (db) => { db.collections.settlementBatches[0].paidAt = String(batchPaidAt); }, undefined, undefined, undefined, /settlementBatch.*paidAt/],
    ];

    for (const [label, dbMut, s6Mut, sumMut, extra, pattern] of mutations) {
      writeFixture(dbMut, s6Mut, extra);
      const sum = makeBaseSummary();
      if (sumMut) sumMut(sum);
      assert.throws(() => validateP1ReworkArtifacts({ runDir: tmpRun, summary: sum }), pattern, `Expected mutation "${label}" to fail`);
    }
  } finally {
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS, DAY_MS, ERROR_CODES, LEDGER_ACCOUNT_CODES, ZERO_FEN, asFen, asRecruitFunnelId, asSettlementBatchId, asUserId, computeTaxBrakeSafeStock,
  type LedgerEntryDoc, type OrderPackageDoc, type RecruitFunnelDoc, type SettlementBatchDoc, type UserDoc, type WeaverAccountDoc, asSkuCode,
} from "@wxtz/shared";
import {
  InMemoryDb, accrueSettledPackage, confirmSettlementBatchPaid, createSettlementBatchAndExportBankCsv, encryptBankCard,
  reconcileAllWeaverAccounts, reconcileDouyinShippingBills, shipmentId, submitFunnelEntryStep1, submitWeeklyYarnClaim,
  voidSettlementBatch, weaverAccountId,
} from "../index.ts";
import { applyTaxBrakeToPlanEntry } from "../kit/capacity.ts";
import { saveCloudAlertWebhookConfig } from "../kit/config.ts";
import { accrueYarnOnShippedTx } from "../kit/ledger.ts";
import { resolveInTransitReturn } from "../services/buyerMall.ts";
import { submitFunnelTrialPhotos } from "../services/funnel.ts";
import { computeCurrentMonthSalesFen, runDailyDueAndStockAlerts } from "../services/governance.ts";
import { T0, TEST_BANK_KEY, mkAddr, mkFunnel, mkOrder, mkPkg, mkShipment, mkSnap, mkStyle, mkWeaver, mkYarn, patchDoc, putMany, seedDoc } from "./_helpers.ts";

test("[L-F1 & L-F3] Settlement confirm re-checks lease inside tx and unscoped batches split payout entries per legalEntityId", async () => {
  const db = new InMemoryDb();
  const card = encryptBankCard("6214830012349901", TEST_BANK_KEY);
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_ent", { realName: "林婉", bankName: "招行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));
  await db.seedBatch(async () => {
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ent_sp", { assignedWeaverId: "usr_w_ent", legalEntityId: "sole_prop", status: "settled_ready", reviewMode: "skip" }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_ent_sp", { status: "signed", carrierCode: "yuantong", trackingNo: "YT_ENT_SP", pickedUpAt: T0 - DAY_MS }));
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ent_ltd", { assignedWeaverId: "usr_w_ent", legalEntityId: "ltd", status: "settled_ready", reviewMode: "skip" }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_ent_ltd", { status: "signed", carrierCode: "yuantong", trackingNo: "YT_ENT_LTD", pickedUpAt: T0 - DAY_MS }));
  });
  await accrueSettledPackage(db, { packageId: "pkg_ent_sp", weaverId: "usr_w_ent", legalEntityId: "sole_prop", craftFeeFen: asFen(2000), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 });
  await accrueSettledPackage(db, { packageId: "pkg_ent_ltd", weaverId: "usr_w_ent", legalEntityId: "ltd", craftFeeFen: asFen(3000), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 + 10 });

  const exp = await createSettlementBatchAndExportBankCsv(db, T0 + 100, TEST_BANK_KEY);
  const batchDoc = await db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(exp.batchId));
  assert.deepEqual(batchDoc?.items[0]?.entityAmounts, { ltd: asFen(3000), sole_prop: asFen(2000) });

  const paid = await confirmSettlementBatchPaid(db, exp.batchId, T0 + 200);
  assert.deepEqual([paid.paidPayees, paid.settledPackages], [1, 2]);
  const payoutEntries = await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.eventType === "payout" && e.bizId === exp.batchId);
  assert.equal(payoutEntries.length, 2);
  assert.deepEqual(
    payoutEntries.map((e) => [e.legalEntityId, e.lines[0]!.debitFen]).sort(([a], [b]) => String(a).localeCompare(String(b))),
    [["ltd", asFen(3000)], ["sole_prop", asFen(2000)]],
  );
  assert.equal((await reconcileAllWeaverAccounts(db)).ok, true);

  await db.seedBatch(async () => {
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ent_sp2", { assignedWeaverId: "usr_w_ent", legalEntityId: "sole_prop", status: "settled_ready", reviewMode: "skip" }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_ent_sp2", { status: "signed", carrierCode: "yuantong", trackingNo: "YT_ENT_SP2", pickedUpAt: T0 - DAY_MS }));
  });
  await accrueSettledPackage(db, { packageId: "pkg_ent_sp2", weaverId: "usr_w_ent", legalEntityId: "sole_prop", craftFeeFen: asFen(1500), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 + 300 });
  const expSp = await createSettlementBatchAndExportBankCsv(db, T0 + 400, TEST_BANK_KEY, "sole_prop");
  assert.equal(expSp.totalAmountFen, asFen(1500));

  const dbLease = new InMemoryDb();
  await dbLease.put(COLLECTIONS.USERS, mkWeaver("usr_w_lease2", { realName: "周晴", bankName: "工行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));
  await dbLease.seedBatch(async () => {
    await seedDoc(dbLease, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_lease2", { assignedWeaverId: "usr_w_lease2", status: "settled_ready", reviewMode: "skip" }));
    await dbLease.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_lease2", { status: "signed", carrierCode: "yuantong", trackingNo: "YT_LEASE2", pickedUpAt: T0 - DAY_MS }));
  });
  await accrueSettledPackage(dbLease, { packageId: "pkg_lease2", weaverId: "usr_w_lease2", craftFeeFen: asFen(2500), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 });
  const expLease = await createSettlementBatchAndExportBankCsv(dbLease, T0 + 100, TEST_BANK_KEY);
  const origTx = dbLease.transaction.bind(dbLease);
  let txCount = 0;
  dbLease.transaction = async (fn) => {
    txCount++;
    if (txCount === 2) {
      await dbLease.atomicUpdate<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(expLease.batchId), () => true, (b) => ({
        ...b,
        confirmLeaseOwner: "stolen_owner",
      }));
    }
    return origTx(fn);
  };
  await assert.rejects(() => confirmSettlementBatchPaid(dbLease, expLease.batchId, T0 + 200), (e: any) => e?.code === ERROR_CODES.CAS_CONFLICT);
  const postedAfterSteal = await dbLease.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.eventType === "payout" && e.bizId === expLease.batchId);
  assert.equal(postedAfterSteal.length, 0);
});

test("[L-F2 & L-F7] computeTaxBrakeSafeStock fails closed on invalid inputs, caps normal zone by budget, and preserves real sales ratio under override", () => {
  const nanRes = computeTaxBrakeSafeStock({ baseSafeQty: 50, readyStockQty: 3, currentMonthSalesFen: Number.NaN, unitPriceFen: 5800 });
  assert.deepEqual([nanRes.brakeLevel, nanRes.craftCapQty, nanRes.adjustedSafeQty], ["hard_stop", 0, 3]);

  const zeroPrice = computeTaxBrakeSafeStock({ baseSafeQty: 50, readyStockQty: 2, currentMonthSalesFen: 0, unitPriceFen: 0 });
  assert.deepEqual([zeroPrice.brakeLevel, zeroPrice.craftCapQty, zeroPrice.adjustedSafeQty], ["hard_stop", 0, 2]);

  const normalOver = computeTaxBrakeSafeStock({
    baseSafeQty: 2000, readyStockQty: 0, currentMonthSalesFen: 0, unitPriceFen: 10_000, warnThresholdFen: 8_000_000, hardStopFen: 9_500_000,
  });
  assert.deepEqual([normalOver.brakeLevel, normalOver.craftCapQty], ["throttle", 950]);

  const plan = applyTaxBrakeToPlanEntry(
    { readyStock: 2, craftCapacity: 100, totalSafeQty: 102 },
    8_750_000,
    10_000,
    { legalEntityId: "sole_prop", monthlyRevenueTaxAlertFen: 8_000_000, taxBrakeFen: 9_500_000 },
    { remainingBudgetOverrideFen: 400_000 },
  );
  assert.deepEqual([plan.taxBrake.brakeLevel, plan.craftCapacity, plan.totalSafeQty], ["throttle", 40, 42]);
});

test("[L-F4 & L-F5] reconcileDouyinShippingBills flags partial overlap conflict unconditionally and rejects mixed positive+negative net<0 batch", async () => {
  const db = new InMemoryDb();
  await putMany(db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_ov1")], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ov1", { orderIds: ["ord_ov1"], status: "shipped", assignedWeaverId: "usr_w1" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_ov1", { trackingNo: "JT_OV_1", fulfillMode: "douyin_online", status: "in_transit" })],
  ]);
  await reconcileDouyinShippingBills(db, {
    bills: [{ trackingNo: "JT_OV_1", billKey: "kA;kB", totalCostFen: asFen(500) }],
    nowUtcMs: T0,
  });
  const ovRes = await reconcileDouyinShippingBills(db, {
    bills: [
      { trackingNo: "JT_OV_1", billKey: "kB;kC", totalCostFen: asFen(600) },
      { trackingNo: "JT_OV_1", billKey: "kD", totalCostFen: asFen(100) },
    ],
    nowUtcMs: T0 + 1000,
  });
  assert.deepEqual(ovRes.casConflictTrackingNos, ["JT_OV_1"]);

  await putMany(db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_neg1")], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_neg1", { orderIds: ["ord_neg1"], status: "shipped", assignedWeaverId: "usr_w1" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_neg1", { trackingNo: "JT_NEG_1", fulfillMode: "douyin_online", status: "in_transit" })],
  ]);
  await assert.rejects(
    () =>
      reconcileDouyinShippingBills(db, {
        bills: [
          { trackingNo: "JT_NEG_1", billKey: "p1", totalCostFen: asFen(400) },
          { trackingNo: "JT_NEG_1", billKey: "r1", totalCostFen: -900 as any },
        ],
        nowUtcMs: T0 + 2000,
      }),
    /净运费为负/,
  );
});

test("[L-F6] In-transit return to weaver stock prevents double yarn accrual on ready-stock reuse with 0 ledger drift", async () => {
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01", { craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) }));
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_ret", { weaverNo: "ZJ26777" }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_ret_1", { totalPaidFen: asFen(5800) }));
  await db.seedBatch(async () => {
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ret_1", {
      channel: "douyin_online", orderIds: ["ord_ret_1"], assignedWeaverId: "usr_w_ret", status: "shipped",
      itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) })],
    }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_ret_1", { status: "in_transit" }));
  });

  await db.transaction((tx) => accrueYarnOnShippedTx(tx, {
    packageId: "pkg_ret_1", weaverId: "usr_w_ret", yarnPoolAccrualFen: asFen(510), nowUtcMs: T0,
  }));
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_ret")))?.yarnPoolBalanceFen, asFen(510));

  await resolveInTransitReturn(db, {
    packageId: "pkg_ret_1", adminUserId: "usr_admin", outcome: "return_to_weaver_stock", nowUtcMs: T0 + 1000,
  });
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_ret")))?.prepaidYarnBalanceFen, asFen(510));
  assert.equal((await db.find(COLLECTIONS.CONFIG, (d) => d._id.startsWith("yarn_prepaid_"))).length, 0);

  const reuseShip = await db.transaction((tx) => accrueYarnOnShippedTx(tx, {
    packageId: "pkg_reuse_2", weaverId: "usr_w_ret", yarnPoolAccrualFen: asFen(510), isReadyStockReuse: true, nowUtcMs: T0 + 2000,
  }));
  assert.equal(reuseShip.posted, true);

  await accrueSettledPackage(db, {
    packageId: "pkg_reuse_2", weaverId: "usr_w_ret", craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510), isReadyStockReuse: true, nowUtcMs: T0 + 8 * DAY_MS,
  });
  const acc = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_ret"));
  assert.equal(acc?.yarnPoolBalanceFen, asFen(510));
  assert.equal(acc?.prepaidYarnBalanceFen, ZERO_FEN);
  assert.equal(acc?.payableBalanceFen, asFen(2800));
  assert.equal((await reconcileAllWeaverAccounts(db)).ok, true);

  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_ret_seed", { totalPaidFen: asFen(5800) }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_ret_2", { totalPaidFen: asFen(5800) }));
  await db.seedBatch(async () => {
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ret_seed", {
      channel: "douyin_online", orderIds: ["ord_ret_seed"], assignedWeaverId: "usr_w_ret", status: "shipped",
      itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) })],
    }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_ret_seed", { status: "in_transit" }));
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ret_2", {
      channel: "douyin_online", orderIds: ["ord_ret_2"], assignedWeaverId: "usr_w_ret", status: "shipped", isReadyStockReuse: true,
      itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) })],
    }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_ret_2", { status: "in_transit" }));
  });
  await db.transaction((tx) => accrueYarnOnShippedTx(tx, {
    packageId: "pkg_ret_seed", weaverId: "usr_w_ret", yarnPoolAccrualFen: asFen(510), nowUtcMs: T0 + 9 * DAY_MS,
  }));
  await resolveInTransitReturn(db, {
    packageId: "pkg_ret_seed", adminUserId: "usr_admin", outcome: "return_to_weaver_stock", nowUtcMs: T0 + 9 * DAY_MS + 50,
  });
  const secondReuseShip = await db.transaction((tx) => accrueYarnOnShippedTx(tx, {
    packageId: "pkg_ret_2", weaverId: "usr_w_ret", yarnPoolAccrualFen: asFen(510), isReadyStockReuse: true, nowUtcMs: T0 + 9 * DAY_MS + 100,
  }));
  assert.equal(secondReuseShip.posted, true);
  await resolveInTransitReturn(db, {
    packageId: "pkg_ret_2", adminUserId: "usr_admin", outcome: "return_to_weaver_stock", nowUtcMs: T0 + 9 * DAY_MS + 200,
  });
  const thirdReuseShip = await db.transaction((tx) => accrueYarnOnShippedTx(tx, {
    packageId: "pkg_reuse_3", weaverId: "usr_w_ret", yarnPoolAccrualFen: asFen(510), isReadyStockReuse: true, nowUtcMs: T0 + 9 * DAY_MS + 300,
  }));
  assert.equal(thirdReuseShip.posted, true);
  const accAfterRepeat = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_ret"));
  assert.equal(accAfterRepeat?.yarnPoolBalanceFen, asFen(1020));
  assert.equal(accAfterRepeat?.prepaidYarnBalanceFen, ZERO_FEN);
  assert.equal((await reconcileAllWeaverAccounts(db)).ok, true);
  assert.equal((await db.find(COLLECTIONS.CONFIG, (d) => d._id.startsWith("yarn_prepaid_"))).length, 0);
});

test("[L-F3 crash-recovery] Split-entity payout entries block voidSettlementBatch and failedWeaverIds hijack after stale confirming crash", async () => {
  const db = new InMemoryDb();
  const card = encryptBankCard("6214830012349902", TEST_BANK_KEY);
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_split_crash", { realName: "沈清", bankName: "招行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));
  await db.seedBatch(async () => {
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sc_sp", { assignedWeaverId: "usr_w_split_crash", legalEntityId: "sole_prop", status: "settled_ready", reviewMode: "skip" }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_sc_sp", { status: "signed", carrierCode: "yuantong", trackingNo: "YT_SC_SP", pickedUpAt: T0 - DAY_MS }));
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sc_ltd", { assignedWeaverId: "usr_w_split_crash", legalEntityId: "ltd", status: "settled_ready", reviewMode: "skip" }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_sc_ltd", { status: "signed", carrierCode: "yuantong", trackingNo: "YT_SC_LTD", pickedUpAt: T0 - DAY_MS }));
  });
  await accrueSettledPackage(db, { packageId: "pkg_sc_sp", weaverId: "usr_w_split_crash", legalEntityId: "sole_prop", craftFeeFen: asFen(2000), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 });
  await accrueSettledPackage(db, { packageId: "pkg_sc_ltd", weaverId: "usr_w_split_crash", legalEntityId: "ltd", craftFeeFen: asFen(3000), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 + 10 });

  const exp = await createSettlementBatchAndExportBankCsv(db, T0 + 100, TEST_BANK_KEY);
  const origTx = db.transaction.bind(db);
  let txCount = 0;
  db.transaction = async (fn) => {
    txCount++;
    if (txCount === 3) throw new Error("SIMULATED_CRASH_BEFORE_FINAL_BATCH_WRITE");
    return origTx(fn);
  };
  await assert.rejects(() => confirmSettlementBatchPaid(db, exp.batchId, T0 + 200), /SIMULATED_CRASH_BEFORE_FINAL_BATCH_WRITE/);
  db.transaction = origTx;

  const afterStaleMs = T0 + 200 + 2 * 60 * 60 * 1000;
  await assert.rejects(
    () => voidSettlementBatch(db, { batchId: exp.batchId, reason: "误作废", now: afterStaleMs }),
    (e: any) => e?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  await assert.rejects(
    () => confirmSettlementBatchPaid(db, exp.batchId, afterStaleMs, { failedWeaverIds: [asUserId("usr_w_split_crash")] }),
    (e: any) => e?.code === ERROR_CODES.CAS_CONFLICT,
  );
  const resumed = await confirmSettlementBatchPaid(db, exp.batchId, afterStaleMs + 1000);
  assert.deepEqual([resumed.paidPayees, resumed.failedPayees, resumed.settledPackages], [0, 0, 0]);
  assert.equal((await reconcileAllWeaverAccounts(db)).ok, true);
});

test("[L-F8 & L-F9] Cross-month paid order is counted in monthly sales and ltd tax alert exemption follows taxBrakeFen", async () => {
  const db = new InMemoryDb();
  const nov15 = Date.parse("2026-11-15T12:00:00+08:00");
  const oct20 = Date.parse("2026-10-20T12:00:00+08:00");
  const nov02 = Date.parse("2026-11-02T12:00:00+08:00");
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_cross_month", {
    status: "paid", legalEntityId: "ltd", totalPaidFen: asFen(9_000_000), createdAt: oct20, paidAt: nov02,
  }));
  const sales = await computeCurrentMonthSalesFen(db, nov15, "ltd");
  assert.equal(sales, asFen(9_000_000));

  await db.put(COLLECTIONS.CONFIG, {
    _id: "finance",
    value: { legalEntityId: "ltd", monthlyRevenueTaxAlertFen: 5_000_000, taxBrakeFen: 9_500_000 },
    updatedAt: nov15,
  });
  const exemptRes = await runDailyDueAndStockAlerts(db, nov15);
  assert.equal(exemptRes.taxAlertTriggered, false);

  await db.put(COLLECTIONS.CONFIG, {
    _id: "finance",
    value: { legalEntityId: "ltd", monthlyRevenueTaxAlertFen: 5_000_000, taxBrakeFen: 9_200_000 },
    updatedAt: nov15 + 1000,
  });
  const activeRes = await runDailyDueAndStockAlerts(db, nov15 + 1000);
  assert.equal(activeRes.taxAlertTriggered, true);
});

test("[L-F10, S-F1, S-F2] Yarn claim rejects invalid skeinRedeemUnitFen, blind review IDs hide userId, and prod webhook rejects loopback/metadata", async () => {
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_y10", { funnelStage: "approved" }));
  await db.put(COLLECTIONS.ADDRESSES, mkAddr("addr_y10", "usr_w_y10", "weaver_send"));
  await db.put(COLLECTIONS.YARN_CATALOG, mkYarn("PACK-TEST-01", { itemType: "material_pack", unitCostFen: asFen(500) }));
  await seedDoc(db, COLLECTIONS.WEAVER_ACCOUNTS, {
    _id: weaverAccountId("usr_w_y10"), userId: "usr_w_y10", depositFen: ZERO_FEN, payableBalanceFen: ZERO_FEN, yarnPoolBalanceFen: asFen(5000), version: 1, updatedAt: T0,
  });
  await assert.rejects(
    () => submitWeeklyYarnClaim(db, {
      weaverId: "usr_w_y10", sendAddrId: "addr_y10", items: [{ yarnCode: "PACK-TEST-01", qty: 1 }],
      shippingFeeFen: ZERO_FEN, skeinRedeemUnitFen: 0 as any, nowUtcMs: T0,
    }),
    /Amount must be positive Fen/,
  );

  const applicantId = "usr_secret_applicant_987654";
  await db.put<UserDoc>(COLLECTIONS.USERS, mkWeaver(applicantId, { funnelStage: "none" }));
  await submitFunnelEntryStep1(db, {
    userId: applicantId, province: "浙江省", city: "杭州市", ageConfirmed: true, quizCorrectCount: 8,
    portfolioPhotoFileIds: ["cloud://p1.jpg", "cloud://p2.jpg", "cloud://p3.jpg"], activeRecruitRegions: ["jzh"], nowUtcMs: T0,
  });
  const funnelAfter1 = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, asRecruitFunnelId(`funnel_${applicantId}`));
  assert.match(funnelAfter1?.portfolioReviewId ?? "", /^rev_portfolio_[0-9a-f]{18}$/);
  assert.equal((funnelAfter1?.portfolioReviewId ?? "").includes(applicantId), false);

  await patchDoc(db, COLLECTIONS.RECRUIT_FUNNEL, `funnel_${applicantId}`, () => mkFunnel(applicantId, { stage: "trial_make", trialAttempts: 0 }));
  const trialRes = await submitFunnelTrialPhotos(db, {
    userId: applicantId, frontPhotoFileId: "cloud://f.jpg", sidePhotoFileId: "cloud://s.jpg", nowUtcMs: T0 + 100,
  });
  assert.match(trialRes.reviewId, /^rev_trial_[0-9a-f]{18}$/);
  assert.equal(trialRes.reviewId.includes(applicantId), false);

  await assert.rejects(
    () => saveCloudAlertWebhookConfig(db, { url: "https://169.254.169.254/latest/meta-data" }, T0),
    (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR,
  );
  const prevStage = process.env.WXTZ_ENV_STAGE;
  process.env.WXTZ_ENV_STAGE = "prod";
  try {
    await assert.rejects(
      () => saveCloudAlertWebhookConfig(db, { url: "http://127.0.0.1:8080/hook" }, T0),
      (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR,
    );
  } finally {
    if (prevStage === undefined) delete process.env.WXTZ_ENV_STAGE;
    else process.env.WXTZ_ENV_STAGE = prevStage;
  }
});

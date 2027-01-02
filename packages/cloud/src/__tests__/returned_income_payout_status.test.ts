import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, DAY_MS, LEDGER_ACCOUNT_CODES, asFen, asLedgerEntryId, asSettlementBatchId, asUserId, type WeaverDashboardResponse } from "@wxtz/shared";
import {
  bindWeaverBankCard,
  completeReturnStationResale,
  confirmPackageSigned,
  confirmSettlementBatchPaid,
  createSettlementBatchAndExportBankCsv,
  postLedgerPair,
  recordDouyinReturnAtStation,
  recordPackageLogisticsLoss,
  sweepSettleEligiblePackages,
} from "../index.ts";
import { TEST_BANK_KEY, T0, createHarness, mkOrder, mkPkg, mkShipment, mkWeaver, putMany, seedCatalog } from "./_helpers.ts";

test("#359: weaver.dashboard incomeEntries reflects advance, resale, partial payout, bank bounce, and full payout on returned packages", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });
  const w1 = mkWeaver("usr_w_ret_359a", { weaverNo: "ZJ26359", pool: "live", doudianAddrSyncState: "synced", weaverOpenid: "oid_w_359a" });
  const w2 = mkWeaver("usr_w_ret_359b", { weaverNo: "ZJ26358", pool: "live", doudianAddrSyncState: "synced", weaverOpenid: "oid_w_359b" });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.USERS, w2],
    [COLLECTIONS.ORDERS, mkOrder("ord_359a", { channel: "douyin_online", externalOrderId: "DY_359A", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_359a", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_359a"], externalOrderIds: ["DY_359A"],
      assignedWeaverId: w1._id, status: "shipped", shippedAt: T0,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_359a", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT_359A" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_359b", { channel: "douyin_online", externalOrderId: "DY_359B", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_359b", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_359b"], externalOrderIds: ["DY_359B"],
      assignedWeaverId: w2._id, status: "shipped", shippedAt: T0,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_359b", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT_359B" })],
  ]);

  await bindWeaverBankCard(h.db, { weaverId: w1._id, realName: "林芳甲", bankName: "招商银行杭州分行", bankCardNo: "6214830099887761", bankCryptoSecret: TEST_BANK_KEY, nowUtcMs: T0 });
  await bindWeaverBankCard(h.db, { weaverId: w2._id, realName: "林芳乙", bankName: "招商银行杭州分行", bankCardNo: "6214830099887762", bankCryptoSecret: TEST_BANK_KEY, nowUtcMs: T0 });

  await confirmPackageSigned(h.db, { packageId: "pkg_359a", signedAtMs: T0 + DAY_MS, now: T0 + DAY_MS });
  await confirmPackageSigned(h.db, { packageId: "pkg_359b", signedAtMs: T0 + DAY_MS, now: T0 + DAY_MS });

  const retA = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_359a", adminUserId: "usr_admin", nowUtcMs: T0 + 2 * DAY_MS });
  const retB = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_359b", adminUserId: "usr_admin", nowUtcMs: T0 + 2 * DAY_MS });

  const dashA1 = await h.weaver<WeaverDashboardResponse>("oid_w_359a", "weaver.dashboard", {}, T0 + 2 * DAY_MS + 1000);
  const entryA1 = dashA1.incomeEntries.find((e) => e.packageId === "pkg_359a");
  assert.equal(entryA1?.status, "returned");
  assert.equal(entryA1?.craftFeeFen, asFen(1400));
  assert.equal(entryA1?.paidCraftFeeFen, asFen(0));
  assert.equal(entryA1?.returnPayoutStage, "advance_unpaid");

  const batch1 = await createSettlementBatchAndExportBankCsv(h.db, T0 + 3 * DAY_MS, TEST_BANK_KEY);
  await confirmSettlementBatchPaid(h.db, asSettlementBatchId(batch1.batchId), T0 + 3 * DAY_MS + 1000, {
    failedWeaverIds: [asUserId(w2._id)],
    failReasons: { [w2._id]: "户名不符退票" },
  });

  const dashA2 = await h.weaver<WeaverDashboardResponse>("oid_w_359a", "weaver.dashboard", {}, T0 + 3 * DAY_MS + 2000);
  const entryA2 = dashA2.incomeEntries.find((e) => e.packageId === "pkg_359a");
  assert.equal(dashA2.account.payableBalanceFen, asFen(0));
  assert.equal(entryA2?.craftFeeFen, asFen(1400));
  assert.equal(entryA2?.paidCraftFeeFen, asFen(1400));
  assert.equal(entryA2?.returnPayoutStage, "settled");

  const dashB1 = await h.weaver<WeaverDashboardResponse>("oid_w_359b", "weaver.dashboard", {}, T0 + 3 * DAY_MS + 2000);
  const entryB1 = dashB1.incomeEntries.find((e) => e.packageId === "pkg_359b");
  assert.equal(dashB1.account.payableBalanceFen, asFen(1400));
  assert.equal(entryB1?.craftFeeFen, asFen(1400));
  assert.equal(entryB1?.paidCraftFeeFen, asFen(0));
  assert.equal(entryB1?.returnPayoutStage, "advance_unpaid");

  await completeReturnStationResale(h.db, { refundId: retA.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_359A_RS", resalePriceFen: 5800, nowUtcMs: T0 + 4 * DAY_MS });
  await completeReturnStationResale(h.db, { refundId: retB.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_359B_RS", resalePriceFen: 5800, nowUtcMs: T0 + 4 * DAY_MS });

  const dashA3 = await h.weaver<WeaverDashboardResponse>("oid_w_359a", "weaver.dashboard", {}, T0 + 4 * DAY_MS + 1000);
  const entryA3 = dashA3.incomeEntries.find((e) => e.packageId === "pkg_359a");
  assert.equal(dashA3.account.payableBalanceFen, asFen(1400));
  assert.equal(entryA3?.craftFeeFen, asFen(2800));
  assert.equal(entryA3?.paidCraftFeeFen, asFen(1400));
  assert.equal(entryA3?.returnPayoutStage, "partial_paid");

  const dashB2 = await h.weaver<WeaverDashboardResponse>("oid_w_359b", "weaver.dashboard", {}, T0 + 4 * DAY_MS + 1000);
  const entryB2 = dashB2.incomeEntries.find((e) => e.packageId === "pkg_359b");
  assert.equal(dashB2.account.payableBalanceFen, asFen(2800));
  assert.equal(entryB2?.craftFeeFen, asFen(2800));
  assert.equal(entryB2?.paidCraftFeeFen, asFen(0));
  assert.equal(entryB2?.returnPayoutStage, "resale_unpaid");

  const batch2 = await createSettlementBatchAndExportBankCsv(h.db, T0 + 5 * DAY_MS, TEST_BANK_KEY);
  await confirmSettlementBatchPaid(h.db, asSettlementBatchId(batch2.batchId), T0 + 5 * DAY_MS + 1000, {
    failedWeaverIds: [asUserId(w1._id)],
    failReasons: { [w1._id]: "银行卡异常退票" },
  });

  const dashA4 = await h.weaver<WeaverDashboardResponse>("oid_w_359a", "weaver.dashboard", {}, T0 + 5 * DAY_MS + 2000);
  const entryA4 = dashA4.incomeEntries.find((e) => e.packageId === "pkg_359a");
  assert.equal(dashA4.account.payableBalanceFen, asFen(1400));
  assert.equal(entryA4?.paidCraftFeeFen, asFen(1400));
  assert.equal(entryA4?.returnPayoutStage, "partial_paid");

  const dashB3 = await h.weaver<WeaverDashboardResponse>("oid_w_359b", "weaver.dashboard", {}, T0 + 5 * DAY_MS + 2000);
  const entryB3 = dashB3.incomeEntries.find((e) => e.packageId === "pkg_359b");
  assert.equal(dashB3.account.payableBalanceFen, asFen(0));
  assert.equal(entryB3?.craftFeeFen, asFen(2800));
  assert.equal(entryB3?.paidCraftFeeFen, asFen(2800));
  assert.equal(entryB3?.returnPayoutStage, "settled");

  const batch3 = await createSettlementBatchAndExportBankCsv(h.db, T0 + 6 * DAY_MS, TEST_BANK_KEY);
  await confirmSettlementBatchPaid(h.db, asSettlementBatchId(batch3.batchId), T0 + 6 * DAY_MS + 1000);

  const dashA5 = await h.weaver<WeaverDashboardResponse>("oid_w_359a", "weaver.dashboard", {}, T0 + 6 * DAY_MS + 2000);
  const entryA5 = dashA5.incomeEntries.find((e) => e.packageId === "pkg_359a");
  assert.equal(dashA5.account.payableBalanceFen, asFen(0));
  assert.equal(entryA5?.craftFeeFen, asFen(2800));
  assert.equal(entryA5?.paidCraftFeeFen, asFen(2800));
  assert.equal(entryA5?.returnPayoutStage, "settled");
});

test("#359: settled pkg_accrue, paid loss_comp, and prior debits never mark later unpaid return_advance as settled", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });
  const wNorm = mkWeaver("usr_w_359_norm", { weaverNo: "ZJ26357", pool: "live", doudianAddrSyncState: "synced", weaverOpenid: "oid_w_359_norm" });
  const wLoss = mkWeaver("usr_w_359_loss", { weaverNo: "ZJ26356", pool: "live", doudianAddrSyncState: "synced", weaverOpenid: "oid_w_359_loss" });
  const wChron = mkWeaver("usr_w_359_chron", { weaverNo: "ZJ26355", pool: "live", doudianAddrSyncState: "synced", weaverOpenid: "oid_w_359_chron" });
  await putMany(h.db, [
    [COLLECTIONS.USERS, wNorm],
    [COLLECTIONS.USERS, wLoss],
    [COLLECTIONS.USERS, wChron],
    [COLLECTIONS.ORDERS, mkOrder("ord_norm_1", { channel: "douyin_online", externalOrderId: "DY_NORM_1", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_norm_1", { channel: "douyin_online", poolTarget: "live", orderIds: ["ord_norm_1"], externalOrderIds: ["DY_NORM_1"], assignedWeaverId: wNorm._id, status: "shipped", shippedAt: T0 })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_norm_1", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT_NORM_1" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_norm_ret", { channel: "douyin_online", externalOrderId: "DY_NORM_RET", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_norm_ret", { channel: "douyin_online", poolTarget: "live", orderIds: ["ord_norm_ret"], externalOrderIds: ["DY_NORM_RET"], assignedWeaverId: wNorm._id, status: "shipped", shippedAt: T0 })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_norm_ret", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT_NORM_RET" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_loss_1", { channel: "douyin_online", externalOrderId: "DY_LOSS_1", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_loss_1", { channel: "douyin_online", poolTarget: "live", orderIds: ["ord_loss_1"], externalOrderIds: ["DY_LOSS_1"], assignedWeaverId: wLoss._id, status: "shipped", shippedAt: T0 })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_loss_1", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT_LOSS_1" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_loss_ret", { channel: "douyin_online", externalOrderId: "DY_LOSS_RET", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_loss_ret", { channel: "douyin_online", poolTarget: "live", orderIds: ["ord_loss_ret"], externalOrderIds: ["DY_LOSS_RET"], assignedWeaverId: wLoss._id, status: "shipped", shippedAt: T0 })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_loss_ret", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT_LOSS_RET" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_chron_loss", { channel: "douyin_online", externalOrderId: "DY_CHRON_LOSS", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_chron_loss", { channel: "douyin_online", poolTarget: "live", orderIds: ["ord_chron_loss"], externalOrderIds: ["DY_CHRON_LOSS"], assignedWeaverId: wChron._id, status: "shipped", shippedAt: T0 })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_chron_loss", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT_CHRON_LOSS" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_chron_ret", { channel: "douyin_online", externalOrderId: "DY_CHRON_RET", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_chron_ret", { channel: "douyin_online", poolTarget: "live", orderIds: ["ord_chron_ret"], externalOrderIds: ["DY_CHRON_RET"], assignedWeaverId: wChron._id, status: "shipped", shippedAt: T0 })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_chron_ret", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT_CHRON_RET" })],
  ]);

  await bindWeaverBankCard(h.db, { weaverId: wNorm._id, realName: "林芳丙", bankName: "招商银行杭州分行", bankCardNo: "6214830099887763", bankCryptoSecret: TEST_BANK_KEY, nowUtcMs: T0 });
  await bindWeaverBankCard(h.db, { weaverId: wLoss._id, realName: "林芳丁", bankName: "招商银行杭州分行", bankCardNo: "6214830099887764", bankCryptoSecret: TEST_BANK_KEY, nowUtcMs: T0 });
  await bindWeaverBankCard(h.db, { weaverId: wChron._id, realName: "林芳戊", bankName: "招商银行杭州分行", bankCardNo: "6214830099887765", bankCryptoSecret: TEST_BANK_KEY, nowUtcMs: T0 });

  await confirmPackageSigned(h.db, { packageId: "pkg_norm_1", signedAtMs: T0 + DAY_MS, now: T0 + DAY_MS });
  await sweepSettleEligiblePackages(h.db, T0 + 9 * DAY_MS);
  await recordPackageLogisticsLoss(h.db, { packageId: "pkg_loss_1", adminUserId: "usr_admin", nowUtcMs: T0 + 9 * DAY_MS });
  const batchEarly = await createSettlementBatchAndExportBankCsv(h.db, T0 + 10 * DAY_MS, TEST_BANK_KEY);
  await confirmSettlementBatchPaid(h.db, asSettlementBatchId(batchEarly.batchId), T0 + 10 * DAY_MS + 1000);

  await confirmPackageSigned(h.db, { packageId: "pkg_norm_ret", signedAtMs: T0 + 11 * DAY_MS, now: T0 + 11 * DAY_MS });
  await recordDouyinReturnAtStation(h.db, { packageId: "pkg_norm_ret", adminUserId: "usr_admin", nowUtcMs: T0 + 12 * DAY_MS });
  await confirmPackageSigned(h.db, { packageId: "pkg_loss_ret", signedAtMs: T0 + 11 * DAY_MS, now: T0 + 11 * DAY_MS });
  await recordDouyinReturnAtStation(h.db, { packageId: "pkg_loss_ret", adminUserId: "usr_admin", nowUtcMs: T0 + 12 * DAY_MS });

  const dashNorm = await h.weaver<WeaverDashboardResponse>("oid_w_359_norm", "weaver.dashboard", {}, T0 + 12 * DAY_MS + 1000);
  const normRetEntry = dashNorm.incomeEntries.find((e) => e.packageId === "pkg_norm_ret");
  assert.equal(dashNorm.account.payableBalanceFen, asFen(1400));
  assert.equal(normRetEntry?.paidCraftFeeFen, asFen(0));
  assert.equal(normRetEntry?.returnPayoutStage, "advance_unpaid");

  const dashLoss = await h.weaver<WeaverDashboardResponse>("oid_w_359_loss", "weaver.dashboard", {}, T0 + 12 * DAY_MS + 1000);
  const lossRetEntry = dashLoss.incomeEntries.find((e) => e.packageId === "pkg_loss_ret");
  assert.equal(dashLoss.account.payableBalanceFen, asFen(1400));
  assert.equal(lossRetEntry?.paidCraftFeeFen, asFen(0));
  assert.equal(lossRetEntry?.returnPayoutStage, "advance_unpaid");

  await recordPackageLogisticsLoss(h.db, { packageId: "pkg_chron_loss", adminUserId: "usr_admin", nowUtcMs: T0 + 13 * DAY_MS });
  await postLedgerPair(h.db, {
    _id: asLedgerEntryId("payout:batch_chron_legacy:usr_w_359_chron"),
    eventType: "payout",
    bizId: "batch_chron_legacy",
    payeeId: wChron._id,
    settlementBatchId: asSettlementBatchId("batch_chron_legacy"),
    debitAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
    debitSubAccountId: wChron._id,
    creditAccount: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH,
    amountFen: asFen(2800),
    memo: "模拟早于退货的丢件先赔打款",
    createdAt: T0 + 14 * DAY_MS,
  });
  await confirmPackageSigned(h.db, { packageId: "pkg_chron_ret", signedAtMs: T0 + 15 * DAY_MS, now: T0 + 15 * DAY_MS });
  await recordDouyinReturnAtStation(h.db, { packageId: "pkg_chron_ret", adminUserId: "usr_admin", nowUtcMs: T0 + 16 * DAY_MS });

  const dashChron = await h.weaver<WeaverDashboardResponse>("oid_w_359_chron", "weaver.dashboard", {}, T0 + 16 * DAY_MS + 1000);
  const chronRetEntry = dashChron.incomeEntries.find((e) => e.packageId === "pkg_chron_ret");
  assert.equal(dashChron.account.payableBalanceFen, asFen(1400));
  assert.equal(chronRetEntry?.paidCraftFeeFen, asFen(0));
  assert.equal(chronRetEntry?.returnPayoutStage, "advance_unpaid");
});

test("#378: pendingConfirmFen and monthEarnedFen never truncate past 200 normal signed/settled packages while incomeEntries stays capped at 12", async () => {
  const prevMonthTs = Date.parse("2026-11-15T12:00:00+08:00");
  const monthStartDay = Date.parse("2026-12-02T10:00:00+08:00");
  const now = Date.parse("2026-12-25T18:00:00+08:00");
  const h = createHarness({ now });
  await seedCatalog(h.db, { now: prevMonthTs, products: true });
  const weaver = mkWeaver("usr_w_378_norm", {
    weaverNo: "ZJ26378",
    pool: "live",
    doudianAddrSyncState: "synced",
    weaverOpenid: "oid_w_378_norm",
  });
  const items: Array<readonly [typeof COLLECTIONS.USERS | typeof COLLECTIONS.ORDER_PACKAGES | typeof COLLECTIONS.SHIPMENTS, unknown]> = [
    [COLLECTIONS.USERS, weaver],
    // Prior-month signed package (still pending confirmation, must count in pendingConfirmFen only)
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_378_prev_signed", {
      channel: "douyin_online", poolTarget: "live", assignedWeaverId: weaver._id,
      status: "signed", shippedAt: prevMonthTs - DAY_MS, signedAt: prevMonthTs,
      settleEligibleAt: now + DAY_MS, updatedAt: prevMonthTs,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_378_prev_signed", { fulfillMode: "douyin_online", status: "signed", pickedUpAt: prevMonthTs - DAY_MS })],
    // Prior-month signed package settled in current month (must NOT count in current monthEarnedFen)
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_378_prev_settled", {
      channel: "douyin_online", poolTarget: "live", assignedWeaverId: weaver._id,
      status: "settled", shippedAt: prevMonthTs - DAY_MS, signedAt: prevMonthTs,
      settleEligibleAt: prevMonthTs + 7 * DAY_MS, updatedAt: monthStartDay + 1000,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_378_prev_settled", { fulfillMode: "douyin_online", status: "signed", pickedUpAt: prevMonthTs - DAY_MS })],
    // Current-month signed package whose updatedAt < monthStart (updatedAt < signedAt boundary)
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_378_skew_signed", {
      channel: "douyin_online", poolTarget: "live", assignedWeaverId: weaver._id,
      status: "signed", shippedAt: prevMonthTs, signedAt: monthStartDay + 500,
      settleEligibleAt: now + DAY_MS, updatedAt: prevMonthTs + 1000,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_378_skew_signed", { fulfillMode: "douyin_online", status: "signed", pickedUpAt: prevMonthTs })],
  ];

  // 120 current-month signed packages (older updatedAt so they fall behind 110 newer settled packages)
  for (let i = 0; i < 120; i++) {
    const pid = `pkg_378_signed_${String(i).padStart(3, "0")}`;
    const ts = monthStartDay + (i + 1) * 60_000;
    items.push(
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, {
        channel: "douyin_online", poolTarget: "live", assignedWeaverId: weaver._id,
        status: "signed", shippedAt: ts - DAY_MS, signedAt: ts,
        settleEligibleAt: ts + 7 * DAY_MS, updatedAt: ts,
      })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "douyin_online", status: "signed", pickedUpAt: ts - DAY_MS })],
    );
  }
  // 110 current-month settled packages (newer updatedAt)
  for (let i = 0; i < 110; i++) {
    const pid = `pkg_378_settled_${String(i).padStart(3, "0")}`;
    const ts = monthStartDay + 200 * 60_000 + (i + 1) * 60_000;
    items.push(
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, {
        channel: "douyin_online", poolTarget: "live", assignedWeaverId: weaver._id,
        status: "settled", shippedAt: ts - DAY_MS, signedAt: ts,
        settleEligibleAt: ts + 7 * DAY_MS, updatedAt: ts + 10_000,
      })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "douyin_online", status: "signed", pickedUpAt: ts - DAY_MS })],
    );
  }
  await putMany(h.db, items as Parameters<typeof putMany>[1]);

  const dash = await h.weaver<WeaverDashboardResponse>("oid_w_378_norm", "weaver.dashboard", {}, now);
  assert.equal(dash.account.pendingConfirmFen, asFen(122 * 2800), "pendingConfirmFen must sum all 122 signed packages without 200-row truncation");
  assert.equal(dash.account.monthEarnedFen, asFen(231 * 2800), "monthEarnedFen must sum all 231 current-month packages without 200-row truncation");
  assert.equal(dash.incomeEntries.length, 12, "incomeEntries display cap must remain 12");
  assert.equal(dash.incomeEntries[0]?.packageId, "pkg_378_settled_109");
  assert.equal(dash.incomeEntries[11]?.packageId, "pkg_378_settled_098");
});

test("#378: old returned package behind >205 newer packages still counts current-month return_resale_balance in monthEarnedFen and top-12 incomeEntries", async () => {
  const prevMonthTs = Date.parse("2026-11-10T10:00:00+08:00");
  const monthStartDay = Date.parse("2026-12-02T10:00:00+08:00");
  const now = Date.parse("2026-12-25T18:00:00+08:00");
  const h = createHarness({ now: prevMonthTs });
  await seedCatalog(h.db, { now: prevMonthTs, products: true });
  const weaver = mkWeaver("usr_w_378_ret", {
    weaverNo: "ZJ26377",
    pool: "live",
    doudianAddrSyncState: "synced",
    weaverOpenid: "oid_w_378_ret",
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.ORDERS, mkOrder("ord_378_old_ret_top", { channel: "douyin_online", externalOrderId: "DY_378_OLD_RET_TOP", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_378_old_ret_top", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_378_old_ret_top"], externalOrderIds: ["DY_378_OLD_RET_TOP"],
      assignedWeaverId: weaver._id, status: "shipped", shippedAt: prevMonthTs, updatedAt: prevMonthTs,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_378_old_ret_top", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT_378_OLD_TOP" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_378_old_ret_early", { channel: "douyin_online", externalOrderId: "DY_378_OLD_RET_EARLY", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_378_old_ret_early", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_378_old_ret_early"], externalOrderIds: ["DY_378_OLD_RET_EARLY"],
      assignedWeaverId: weaver._id, status: "shipped", shippedAt: prevMonthTs, updatedAt: prevMonthTs,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_378_old_ret_early", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT_378_OLD_EARLY" })],
  ]);

  await bindWeaverBankCard(h.db, {
    weaverId: weaver._id, realName: "林芳退", bankName: "招商银行杭州分行",
    bankCardNo: "6214830099887788", bankCryptoSecret: TEST_BANK_KEY, nowUtcMs: prevMonthTs,
  });

  // Both returned packages signed & returned at station in previous month (advance = 1400 fen each)
  await confirmPackageSigned(h.db, { packageId: "pkg_378_old_ret_top", signedAtMs: prevMonthTs + DAY_MS, now: prevMonthTs + DAY_MS });
  await confirmPackageSigned(h.db, { packageId: "pkg_378_old_ret_early", signedAtMs: prevMonthTs + DAY_MS, now: prevMonthTs + DAY_MS });
  const retTop = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_378_old_ret_top", adminUserId: "usr_admin", nowUtcMs: prevMonthTs + 2 * DAY_MS });
  const retEarly = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_378_old_ret_early", adminUserId: "usr_admin", nowUtcMs: prevMonthTs + 2 * DAY_MS + 1000 });

  // Pay out previous month's advances (2800 fen total)
  const prevBatch = await createSettlementBatchAndExportBankCsv(h.db, prevMonthTs + 3 * DAY_MS, TEST_BANK_KEY);
  await confirmSettlementBatchPaid(h.db, asSettlementBatchId(prevBatch.batchId), prevMonthTs + 3 * DAY_MS + 1000);

  // One old returned package gets resale balance early in current month (will be pushed below top 12 by newer packages)
  await completeReturnStationResale(h.db, {
    refundId: retEarly.refund._id, adminUserId: "usr_admin",
    resaleOrderId: "DY_378_RS_EARLY", resalePriceFen: 5800, nowUtcMs: monthStartDay,
  });

  // 206 newer settled packages in current month push both old returned packages past the top-200 updatedAt window
  const newerItems: Array<readonly [typeof COLLECTIONS.ORDER_PACKAGES | typeof COLLECTIONS.SHIPMENTS, unknown]> = [];
  for (let i = 0; i < 206; i++) {
    const pid = `pkg_378_new_${String(i).padStart(3, "0")}`;
    const ts = monthStartDay + (i + 1) * 60_000;
    newerItems.push(
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, {
        channel: "douyin_online", poolTarget: "live", assignedWeaverId: weaver._id,
        status: "settled", shippedAt: ts - DAY_MS, signedAt: ts,
        settleEligibleAt: ts + 7 * DAY_MS, updatedAt: ts + 5000,
      })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "douyin_online", status: "signed", pickedUpAt: ts - DAY_MS })],
    );
  }
  newerItems.push(
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_378_ret_uncomp", {
      channel: "douyin_online", poolTarget: "live", assignedWeaverId: weaver._id,
      status: "returned", updatedAt: now - 1000,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_378_ret_uncomp", { fulfillMode: "douyin_online", status: "signed", pickedUpAt: monthStartDay })],
  );
  await putMany(h.db, newerItems as Parameters<typeof putMany>[1]);

  // The other old returned package gets resale balance at the latest timestamp (must rank #1 in incomeEntries)
  await completeReturnStationResale(h.db, {
    refundId: retTop.refund._id, adminUserId: "usr_admin",
    resaleOrderId: "DY_378_RS_TOP", resalePriceFen: 5800, nowUtcMs: now - 10_000,
  });

  const dash = await h.weaver<WeaverDashboardResponse>("oid_w_378_ret", "weaver.dashboard", {}, now);
  assert.equal(
    dash.account.monthEarnedFen,
    asFen(206 * 2800 + 1400 + 1400),
    "monthEarnedFen must include all 206 newer packages plus both current-month return_resale_balance credits (excluding prior-month advances)",
  );
  assert.equal(dash.incomeEntries.length, 12, "incomeEntries display cap must remain 12");
  assert.equal(dash.incomeEntries[0]?.packageId, "pkg_378_old_ret_top", "recently resold old returned package must appear at top of incomeEntries");
  assert.equal(dash.incomeEntries[0]?.status, "returned");
  assert.equal(dash.incomeEntries[0]?.craftFeeFen, asFen(2800));
  assert.equal(dash.incomeEntries[0]?.paidCraftFeeFen, asFen(1400));
  assert.equal(dash.incomeEntries[0]?.returnPayoutStage, "partial_paid");
  assert.equal(dash.incomeEntries[1]?.packageId, "pkg_378_new_205");
});

test("#378 /interrogate: safe bizId handling, invalid return bizId backfill, updatedAt>latestAt returned pkg, and equal-timestamp ASCII tie-break", async () => {
  const prevMonthTs = Date.parse("2026-11-10T10:00:00+08:00");
  const now = Date.parse("2026-12-25T18:00:00+08:00");

  // 1) Unsafe/blank/padded bizIds + invalid return bizIds never crash or crowd out valid returned entries, and updatedAt>latestAt returned pkg ranks #1
  const h1 = createHarness({ now });
  await seedCatalog(h1.db, { now: prevMonthTs, products: true });
  const w1 = mkWeaver("usr_w_378_edge1", { weaverNo: "ZJ26376", pool: "live", doudianAddrSyncState: "synced", weaverOpenid: "oid_w_378_edge1" });
  await h1.db.put(COLLECTIONS.USERS, w1);

  for (let i = 0; i < 13; i++) {
    const pid = `pkg_378_ret_${String(i).padStart(2, "0")}`;
    const ts = prevMonthTs + i * 60_000;
    await putMany(h1.db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, {
        channel: "douyin_online", poolTarget: "live", assignedWeaverId: w1._id,
        status: "returned", updatedAt: i === 0 ? now - 1000 : ts,
      })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "douyin_online", status: "signed", pickedUpAt: ts - DAY_MS })],
    ]);
    await postLedgerPair(h1.db, {
      _id: asLedgerEntryId(`ret_adv:${pid}`),
      eventType: "return_advance",
      bizId: i === 1 ? ` ${pid} ` : pid,
      payeeId: w1._id,
      debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST,
      creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
      creditSubAccountId: w1._id,
      amountFen: asFen(1400),
      memo: "历史退货预付",
      createdAt: ts,
    });
  }
  // Unsafe & non-returned newer return ledgers that must be skipped without crashing or consuming valid top-12 slots
  for (const [idx, badBizId] of ["   ", "legacy/unsafe_pkg", "pkg_378_missing_99"].entries()) {
    await postLedgerPair(h1.db, {
      _id: asLedgerEntryId(`ret_adv:bad_${idx}`),
      eventType: "return_advance",
      bizId: badBizId,
      payeeId: w1._id,
      debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST,
      creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
      creditSubAccountId: w1._id,
      amountFen: asFen(1400),
      memo: "脏退货bizId",
      createdAt: now - 5000 + idx,
    });
  }
  await postLedgerPair(h1.db, {
    _id: asLedgerEntryId("accrue:legacy_unsafe_norm"),
    eventType: "pkg_accrue",
    bizId: "legacy/unsafe_norm",
    payeeId: w1._id,
    debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST,
    creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
    creditSubAccountId: w1._id,
    amountFen: asFen(2800),
    memo: "历史非法bizId普通单",
    createdAt: prevMonthTs,
  });

  const dash1 = await h1.weaver<WeaverDashboardResponse>("oid_w_378_edge1", "weaver.dashboard", {}, now);
  assert.equal(dash1.incomeEntries.length, 12);
  assert.equal(dash1.incomeEntries[0]?.packageId, "pkg_378_ret_00", "returned package updated this month (updatedAt > latestAt) must rank #1");
  assert.equal(dash1.incomeEntries[1]?.packageId, "pkg_378_ret_12", "invalid bizIds must not crowd out valid returned packages");
  assert.equal(dash1.incomeEntries[11]?.packageId, "pkg_378_ret_02");

  // 2) Equal updatedAt batch settlement (>12 pkgs inserted in reverse order) sorts deterministically by ASCII _id asc
  const h2 = createHarness({ now });
  await seedCatalog(h2.db, { now: prevMonthTs, products: true });
  const w2 = mkWeaver("usr_w_378_edge2", { weaverNo: "ZJ26375", pool: "live", doudianAddrSyncState: "synced", weaverOpenid: "oid_w_378_edge2" });
  const sameTs = Date.parse("2026-12-15T12:00:00+08:00");
  const batchItems: Array<readonly [typeof COLLECTIONS.USERS | typeof COLLECTIONS.ORDER_PACKAGES | typeof COLLECTIONS.SHIPMENTS, unknown]> = [[COLLECTIONS.USERS, w2]];
  for (let i = 14; i >= 0; i--) {
    const pid = `pkg_378_eq_${String(i).padStart(2, "0")}`;
    batchItems.push(
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, {
        channel: "douyin_online", poolTarget: "live", assignedWeaverId: w2._id,
        status: "settled", shippedAt: sameTs - 8 * DAY_MS, signedAt: sameTs - 7 * DAY_MS,
        settleEligibleAt: sameTs, updatedAt: sameTs,
      })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "douyin_online", status: "signed", pickedUpAt: sameTs - 8 * DAY_MS })],
    );
  }
  await putMany(h2.db, batchItems as Parameters<typeof putMany>[1]);

  const dash2 = await h2.weaver<WeaverDashboardResponse>("oid_w_378_edge2", "weaver.dashboard", {}, now);
  assert.equal(dash2.incomeEntries.length, 12);
  assert.deepEqual(
    dash2.incomeEntries.map((e) => e.packageId),
    Array.from({ length: 12 }, (_, i) => `pkg_378_eq_${String(i).padStart(2, "0")}`),
  );
});

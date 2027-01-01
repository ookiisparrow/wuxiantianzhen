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

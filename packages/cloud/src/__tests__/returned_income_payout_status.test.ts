import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, DAY_MS, asFen, asSettlementBatchId, asUserId, type WeaverDashboardResponse } from "@wxtz/shared";
import {
  bindWeaverBankCard,
  completeReturnStationResale,
  confirmPackageSigned,
  confirmSettlementBatchPaid,
  createSettlementBatchAndExportBankCsv,
  recordDouyinReturnAtStation,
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

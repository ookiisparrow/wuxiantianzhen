import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { AppError, CLOUD_INDEX_SPEC, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, MINUTE_MS, WEAVER_DEPOSIT_FEN, ZERO_FEN, asAddressId, asFen, asLedgerEntryId, asNotificationId, asOrderId, asPackageId, asPhotoReviewId, asRefundId, asSettlementBatchId, asSkuCode, asTicketId, asTrackingNo, asUserId, asWeaverAccountId, asYarnClaimId, isDoudianDispatchEligibleWeaver, type DispatchOfferDoc, type LedgerEntryDoc, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type PaymentDoc, type PhotoReviewDoc, type RecruitFunnelDoc, type RefundDoc, type SettlementBatchDoc, type ShipmentDoc, type SystemConfigDoc, type TicketDoc, type UserDoc, type WeaverAccountDoc, type WeaverStockDoc } from "@wxtz/shared";
import { DLQ_INVARIANT_QUARANTINE_SCENE, InMemoryDb, WxCloudDbAdapter, accrueSettledPackage, adminArbitratePhotoReview, adminManageWeaverStatus, applyShippedWeaverStatsBatch, bindWeaverBankCard, buildDoudianAddressDeletionTodos, buildDoudianAddressTodos, cancelWeeklyYarnClaim, classifyReservedConfigKey, commitDouyinImport, confirmSettlementBatchPaid, createMockExternalPorts, createMpBuyerOrder, createSettlementBatchAndExportBankCsv, debitYarnPoolAtomic, dispatchOfferId, encryptBankCard, getSystemConfig, handleKuaidi100Webhook, handleWxPaySuccessWebhook, holdPackageByAdmin, isHardProtectedConfigKey, ledgerKeyPay, listOpenDeadLetters, loginOrMergeUser, mergeSystemConfig, patchUserFieldsAtomic, paymentId, postLedgerEntry, postLedgerPair, promoteWeaverPoolService, reassignManualHoldPackage, reconcileAllWeaverAccounts, reconcileStuckRefundingDocs, reconcileWeaverAccount, recordWeaverDeposit, recruitFunnelId, releaseMakingOrderVoluntarily, requestMpBuyerRefund, requestWeaverExit, reserveUniqueKeyTx, resolvePendingRefundByAdmin, respondDispatchOffer, revokePackageActiveOfferTx, setWeaverOrderAcceptance, shipmentId, signContractAndApproveWeaver, submitFinishedWork, submitReviewerDecision, submitWeeklyYarnClaim, sweepExpiredUnpaidOrders, sweepOffersAndStalledPackages, sweepSettleEligiblePackages, syncWeaverDoudianAddressService, upsertConfigDocAtomic, upsertReviewerAccount, upsertSystemConfig, upsertWeaverProfileService, voidSettlementBatch, weaverAccountId, weaverResolveEarlyRefundChoice, weaverStockId, withAllocatedWeaverShortCodeTx, type DbAdapter, type TxDbAdapter, type WxCloudDatabase } from "../index.ts";
import { closeUnpaidOrderWithStockRelease } from "../kit/orderLifecycle.ts";
import { T0, TEST_BANK_KEY, createHarness, makeMockWxDb, mkAddr, mkDyRow, mkFunnel, mkOffer, mkOrder, mkPayment, mkPkg, mkRefund, mkShipment, mkStock, mkWeaver, mkYarn, patchDoc, putMany, seedCatalog, seedDoc } from "./_helpers.ts";

function wrapTxLedgerInsertFail(db: InMemoryDb, errorMessage: string): DbAdapter {
  return {
    get: db.get.bind(db), find: db.find.bind(db), findWhere: db.findWhere.bind(db),
    insert: db.insert.bind(db), put: db.put.bind(db), atomicUpdate: db.atomicUpdate.bind(db), remove: db.remove.bind(db),
    transaction: <T>(fn: (tx: TxDbAdapter) => Promise<T>) => db.transaction(async (realTx) => {
      const faultyTx: TxDbAdapter = {
        isTransaction: true,
        get: realTx.get.bind(realTx),
        put: realTx.put.bind(realTx), atomicUpdate: realTx.atomicUpdate.bind(realTx), remove: realTx.remove.bind(realTx),
        transaction: async (inner) => inner(faultyTx),
        insert: async (col, doc) => { if (col === COLLECTIONS.LEDGER_ENTRIES) throw new Error(errorMessage); return realTx.insert(col, doc); },
      };
      return fn(faultyTx);
    }),
  };
}

test("#5: Concurrent duplicate webhook.wxpay notifications build exactly ONE OrderPackage", async () => {
  const db = new InMemoryDb();
  const { mtoProductId } = await seedCatalog(db, { now: T0, products: true });
  const w = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r5", phone: "13930000001", nowUtcMs: T0 })).user;
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w._id, () => true, (u) => ({ ...u, pool: "mp", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300 }));
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_r5", phone: "13930000002", nowUtcMs: T0 })).user;
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_r5", buyer._id, "buyer_recv"));
  const { order } = await createMpBuyerOrder(db, { buyerUserId: buyer._id, productId: mtoProductId, receiverAddrId: "addr_r5", qty: 1, mchId: "MCH_PROD", nowUtcMs: T0 });
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => handleWxPaySuccessWebhook(db, { orderId: order._id, wxTransactionId: `WX_TX_DUP_${i}`, nowUtcMs: T0 + 100 })));
  assert.deepEqual([results.filter((r) => !r.alreadyProcessed).length, new Set(results.map((r) => r.packageId)).size, (await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true)).length], [1, 1, 1]);
});

test("#6: Pre-making instant refund racing against weaver accept cannot refund AND keep making", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r6", phone: "13930000003", nowUtcMs: T0 })).user;
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_r6", phone: "13930000004", nowUtcMs: T0 })).user;
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_r6", { buyerUserId: buyer._id }));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_r6", { orderIds: ["ord_r6"], buyerUserId: buyer._id, assignedWeaverId: weaver._id, status: "offered" }));
  await db.insert(COLLECTIONS.DISPATCH_OFFERS, mkOffer("offer_pkg_r6_1", "pkg_r6", weaver._id, { expireAt: T0 + DAY_MS }));
  const [acceptSettled, refundSettled] = await Promise.allSettled([
    respondDispatchOffer(db, { packageId: "pkg_r6", weaverId: weaver._id, action: "accept", nowUtcMs: T0 + 50 }),
    requestMpBuyerRefund(db, { orderId: "ord_r6", buyerUserId: buyer._id, reason: "手滑取消", paymentPort: ports.payment, nowUtcMs: T0 + 50 }),
  ]);
  const pkgFinal = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_r6")))!;
  if (pkgFinal.status === "making") assert.deepEqual([acceptSettled.status, ports.logs.refunds.length, refundSettled.status], ["fulfilled", 0, "rejected"]);
  else assert.deepEqual([pkgFinal.status, ports.logs.refunds.length], ["cancelled_full", 1]);
});

test("#7: resolvePendingRefundByAdmin validates package-status branch BEFORE calling WeChat Pay refund", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_r7", phone: "13930000005", nowUtcMs: T0 })).user;
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_r7", { buyerUserId: buyer._id }));
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_r7", { orderIds: ["ord_r7"], buyerUserId: buyer._id, itemsSnapshot: [], status: "shipped", shippedAt: T0 })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_r7", { status: "in_transit", pickedUpAt: T0 })],
  ]);
  await db.insert(COLLECTIONS.REFUNDS, mkRefund("ref_r7_invalid", "ord_r7", "pkg_r7", { trigger: "buyer_return_7d", weaverCraftPolicy: "forfeit_craft_only", reason: "未签收申请7天退货" }));
  await assert.rejects(() => resolvePendingRefundByAdmin(db, { refundId: "ref_r7_invalid", adminUserId: "usr_admin", approve: true, paymentPort: ports.payment, nowUtcMs: T0 + 1000 }), (err: any) => err?.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  assert.deepEqual([ports.logs.refunds.length, (await db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("ref_r7_invalid")))!.status], [0, "pending_review"]);
});

test("#8: Bank payout export blocks next-day duplicate batch while an exported batch is unpaid", async () => {
  const db = new InMemoryDb();
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r8", phone: "13930000006", nowUtcMs: T0 })).user;
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, weaver._id, () => true, (u) => ({ ...u, weaverNo: "WV-R8", realName: "林织女", bankCardEncrypted: "6222021234560008" }));
  await accrueSettledPackage(db, { packageId: "pkg_r8_1", weaverId: weaver._id, craftFeeFen: asFen(3000), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: asFen(500), nowUtcMs: T0 });
  const b1 = await createSettlementBatchAndExportBankCsv(db, T0);
  assert.deepEqual([b1.payeeCount, b1.totalAmountFen], [1, asFen(3000)]);
  await assert.rejects(() => createSettlementBatchAndExportBankCsv(db, T0 + DAY_MS), (err: any) => err?.code === ERROR_CODES.CAS_CONFLICT);
  await confirmSettlementBatchPaid(db, b1.batchId, T0 + 10_000);
  const b2 = await createSettlementBatchAndExportBankCsv(db, T0 + DAY_MS);
  assert.deepEqual([b2.payeeCount, b2.totalAmountFen], [0, ZERO_FEN]);
});

test("#9 & #10: Concurrent yarn claim debits once and transactional ledger rolls back completely on insert failure", async () => {
  const db = new InMemoryDb();
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r9", phone: "13930000007", nowUtcMs: T0 })).user;
  await accrueSettledPackage(db, { packageId: "pkg_r9_1", weaverId: weaver._id, craftFeeFen: asFen(5000), weaverShipShareFen: ZERO_FEN, yarnPoolAccrualFen: asFen(5000), nowUtcMs: T0 });
  const results = await Promise.all(Array.from({ length: 4 }, () => debitYarnPoolAtomic(db, { claimId: "claim_r9_dup", weaverId: weaver._id, totalQty: 3, hasMaterialPack: false, materialsCostFen: asFen(1200), shippingFeeFen: asFen(250), nowUtcMs: T0 + 100 })));
  assert.deepEqual([results.filter((r) => r.posted).length, results.filter((r) => r.alreadyExists).length, (await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaver._id)))?.yarnPoolBalanceFen, (await reconcileWeaverAccount(db, weaver._id)).ok], [1, 3, asFen(3550), true]);
  await assert.rejects(() => postLedgerEntry(wrapTxLedgerInsertFail(db, "Simulated CloudBase timeout on ledger insert"), {
    _id: asLedgerEntryId("yarn_out:claim_crash_rollback"), eventType: "yarn_out", bizId: "claim_crash_rollback", payeeId: weaver._id, memo: "crash test", createdAt: T0 + 200,
    lines: [{ accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: weaver._id, debitFen: asFen(1000), creditFen: ZERO_FEN }, { accountCode: LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE, debitFen: ZERO_FEN, creditFen: asFen(1000) }],
  }), /Simulated CloudBase timeout/);
  assert.deepEqual([(await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaver._id)))?.yarnPoolBalanceFen, (await reconcileWeaverAccount(db, weaver._id)).ok], [asFen(3550), true]);
});

test("#11: sweepSettleEligiblePackages rolls back settled_ready to signed if ledger accrual fails", async () => {
  const db = new InMemoryDb();
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r11", phone: "13930000008", nowUtcMs: T0 })).user;
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_r11_tx", { orderIds: ["ord_r11"], assignedWeaverId: weaver._id, status: "signed", dispatchableAt: T0 - 10 * DAY_MS, shippedAt: T0 - 9 * DAY_MS, signedAt: T0 - 8 * DAY_MS, settleEligibleAt: T0 - DAY_MS })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_r11_tx", { status: "signed", pickedUpAt: T0 - 9 * DAY_MS })],
  ]);
  const failSweep = await sweepSettleEligiblePackages(wrapTxLedgerInsertFail(db, "Transient ledger write error"), T0);
  assert.deepEqual([failSweep.settledReadyCount, failSweep.failedCount, (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_r11_tx")))?.status], [0, 1, "signed"]);
  assert.match(failSweep.failedPackages[0]!.error, /Transient ledger write error/);
  const okSweep = await sweepSettleEligiblePackages(db, T0 + 1000);
  assert.deepEqual([okSweep.settledReadyCount, okSweep.failedCount, (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_r11_tx")))?.status, (await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaver._id)))?.payableBalanceFen], [1, 0, "settled_ready", asFen(2800)]);
});

test("#12: Concurrent Douyin CSV commits claim externalOrderIndex first and NEVER create duplicate packages", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const row = mkDyRow("DY_RACE_20261129_01", { city: "宁波市", maskedName: "林**", maskedPhone: "139****0001" });
  const results = await Promise.all(Array.from({ length: 4 }, () => commitDouyinImport(db, { orderRows: [row], confirmZeroRefundsToday: true, dispatchableAtMs: T0 + DAY_MS, nowUtcMs: T0 })));
  assert.deepEqual([results.reduce((s, r) => s + r.createdPackages, 0), (await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true)).length], [1, 1]);
});

test("#13: Legacy deposit exit uses deterministic outRefundNo (no timestamp) across retries", async () => {
  const db = new InMemoryDb();
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r13", phone: "13930000009", nowUtcMs: T0 })).user;
  await db.insert(COLLECTIONS.PAYMENTS, mkPayment("DEP_r13", { buyerUserId: weaver._id, mchId: "MCH_PROD", amountFen: WEAVER_DEPOSIT_FEN, status: "paid", paidAt: T0 - DAY_MS }));
  await recordWeaverDeposit(db, weaver._id, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, T0 - DAY_MS);
  const seen: string[] = []; let failOnce = true;
  const flakyPort = { async initiateRefund(req: { outRefundNo: string }) { seen.push(req.outRefundNo); if (failOnce) { failOnce = false; throw new Error("Simulated WeChat Pay timeout"); } return { wxRefundId: "WX_REF_DEP_OK", status: "SUCCESS" as const }; } };
  await assert.rejects(() => requestWeaverExit(db, { weaverId: weaver._id, paymentPort: flakyPort, nowUtcMs: T0 }), /Simulated WeChat Pay timeout/);
  assert.equal((await requestWeaverExit(db, { weaverId: weaver._id, paymentPort: flakyPort, nowUtcMs: T0 + 60_000 })).refundedFen, WEAVER_DEPOSIT_FEN);
  assert.deepEqual(seen, ["REF_DEP_pay_DEP_r13", "REF_DEP_pay_DEP_r13"]);
});

test("Blast-radius proof: WxCloudDbAdapter.transaction runs re-entrant postLedgerEntry + atomicUpdate inside ONE runTransaction", async () => {
  const innerWx = makeMockWxDb(new InMemoryDb());
  let runTxCalls = 0;
  const countedWx: WxCloudDatabase = { collection: (n) => innerWx.collection(n), async runTransaction<T>(fn: (tx: WxCloudDatabase) => Promise<T>): Promise<T> { runTxCalls++; return innerWx.runTransaction(() => fn(countedWx)); } };
  const adapter = new WxCloudDbAdapter(countedWx);
  await adapter.transaction(async (tx) => { await accrueSettledPackage(tx, { packageId: "pkg_wx_tx_1", weaverId: "usr_wx_1", craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: asFen(600), nowUtcMs: T0 }); });
  const acc = await adapter.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_wx_1"));
  assert.deepEqual([runTxCalls, acc?.payableBalanceFen, acc?.yarnPoolBalanceFen], [1, asFen(2800), asFen(600)]);
});

test("Interrogate A1/A3/A4/B5: InMemoryDb forbids find/findWhere in tx, isolates uncommitted writes & rollbacks, and 0-payee batch never deadlocks", async () => {
  const db = new InMemoryDb();
  // @ts-expect-error TxDbAdapter forbids findWhere at compile time; runtime also rejects with FORBIDDEN
  await assert.rejects(() => db.transaction(async (tx) => tx.findWhere(COLLECTIONS.ORDER_PACKAGES, { status: "signed" })), (err: any) => err?.code === ERROR_CODES.FORBIDDEN);
  await accrueSettledPackage(db, { packageId: "pkg_iso_1", weaverId: "usr_iso_1", craftFeeFen: asFen(2000), weaverShipShareFen: ZERO_FEN, yarnPoolAccrualFen: asFen(2000), nowUtcMs: T0 });
  let sawDirtyRead = false; let resumeTx!: () => void;
  const txPromise = db.transaction(async (tx) => {
    await tx.atomicUpdate<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_iso_1"), () => true, (c) => ({ ...c, yarnPoolBalanceFen: ZERO_FEN, version: c.version + 1 }));
    await new Promise<void>((r) => { resumeTx = r; });
    throw new Error("FORCE_ROLLBACK");
  });
  await new Promise((r) => setTimeout(r, 10));
  if ((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_iso_1")))?.yarnPoolBalanceFen !== asFen(2000)) sawDirtyRead = true;
  await db.put(COLLECTIONS.CONFIG, { _id: "unrelated_doc", value: { ok: true }, updatedAt: T0 });
  resumeTx();
  await assert.rejects(() => txPromise, /FORCE_ROLLBACK/);
  assert.ok(!sawDirtyRead && Boolean(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "unrelated_doc")));
  const emptyBatch = await createSettlementBatchAndExportBankCsv(db, T0);
  assert.deepEqual([emptyBatch.payeeCount, (await db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(emptyBatch.batchId)))!.status], [0, "paid"]);
  await db.insert(COLLECTIONS.USERS, mkWeaver("usr_iso_1", { phone: "13940000001", verifyLevel: "full", realName: "陈不锁", bankCardEncrypted: "6222020000000001" }));
  const day2 = await createSettlementBatchAndExportBankCsv(db, T0 + DAY_MS);
  assert.deepEqual([day2.payeeCount, day2.totalAmountFen], [1, asFen(2000)]);
});

test("Interrogate A2: Concurrent submitWeeklyYarnClaim with different quantities cannot overwrite claim or mint yarn balance", async () => {
  const db = new InMemoryDb();
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_a2", phone: "13940000002", nowUtcMs: T0 })).user;
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_a2", weaver._id, "weaver_send"));
  await db.insert(COLLECTIONS.YARN_CATALOG, mkYarn("YARN-W"));
  await accrueSettledPackage(db, { packageId: "pkg_a2", weaverId: weaver._id, craftFeeFen: asFen(1500), weaverShipShareFen: ZERO_FEN, yarnPoolAccrualFen: asFen(1500), nowUtcMs: T0 });
  const [r3, r10] = await Promise.allSettled([
    submitWeeklyYarnClaim(db, { weaverId: weaver._id, sendAddrId: "addr_a2", items: [{ yarnCode: "YARN-W", qty: 3 }], shippingFeeFen: asFen(250), nowUtcMs: T0 + 100 }),
    submitWeeklyYarnClaim(db, { weaverId: weaver._id, sendAddrId: "addr_a2", items: [{ yarnCode: "YARN-W", qty: 10 }], shippingFeeFen: asFen(250), nowUtcMs: T0 + 100 }),
  ]);
  assert.deepEqual([r3.status, r10.status], ["fulfilled", "rejected"]);
  await cancelWeeklyYarnClaim(db, { claimId: asYarnClaimId((r3 as PromiseFulfilledResult<{ _id: string }>).value._id), weaverId: weaver._id, nowUtcMs: T0 + 200 });
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaver._id)))?.yarnPoolBalanceFen, asFen(1500));
});

test("Interrogate B1/B2/B3/B6: Refund gateway failure -> retryable failed, making logistics_loss blocked, concurrent weaver exits converge", async () => {
  const db = new InMemoryDb();
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_b12", phone: "13940000003", nowUtcMs: T0 })).user;
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_b12", phone: "13940000004", nowUtcMs: T0 })).user;
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_b1", { buyerUserId: buyer._id }));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_b1", { orderIds: ["ord_b1"], buyerUserId: buyer._id, itemsSnapshot: [], status: "waiting_dispatch", attemptCount: 0 }));
  let failOnce = true;
  const flakyPort = { async initiateRefund() { if (failOnce) { failOnce = false; throw new Error("WX_PAY_502"); } return { wxRefundId: "WX_REF_RETRY_OK", status: "SUCCESS" as const }; } };
  await assert.rejects(() => requestMpBuyerRefund(db, { orderId: "ord_b1", buyerUserId: buyer._id, reason: "拍错了", paymentPort: flakyPort, nowUtcMs: T0 + 100 }), /WX_PAY_502/);
  const refs = await db.find<any>(COLLECTIONS.REFUNDS, (r) => r.orderId === "ord_b1");
  assert.deepEqual([(await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_b1")))?.status, refs.length, refs[0]!.status], ["paid", 1, "refunding"]);
  const retried = await resolvePendingRefundByAdmin(db, { refundId: refs[0]!._id, adminUserId: "usr_admin", approve: true, paymentPort: flakyPort, nowUtcMs: T0 + 200 });
  assert.deepEqual([retried.status, retried.wxRefundId, (await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_b1")))?.status], ["succeeded", "WX_REF_RETRY_OK", "refunded"]);
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_b3", { buyerUserId: buyer._id }));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_b3", { orderIds: ["ord_b3"], buyerUserId: buyer._id, assignedWeaverId: weaver._id, itemsSnapshot: [], status: "making" }));
  await assert.rejects(() => requestMpBuyerRefund(db, {
    orderId: "ord_b3", buyerUserId: buyer._id,
    // @ts-expect-error PR-16a: logistics_loss is rejected at compile time
    trigger: "logistics_loss", reason: "伪造丢件", nowUtcMs: T0 + 300,
  }), (err: any) => err?.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  const wB6 = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_b6", phone: "13940000009", nowUtcMs: T0 })).user;
  await db.insert(COLLECTIONS.PAYMENTS, mkPayment("DEP_b6", { buyerUserId: wB6._id, mchId: "MCH_PROD", amountFen: WEAVER_DEPOSIT_FEN, status: "paid", paidAt: T0 - DAY_MS }));
  await recordWeaverDeposit(db, wB6._id, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, T0 - DAY_MS);
  let refundCalls = 0;
  const okPort = { async initiateRefund() { refundCalls++; return { wxRefundId: "WX_DEP_B6", status: "SUCCESS" as const }; } };
  const exitRace = await Promise.allSettled([
    requestWeaverExit(db, { weaverId: wB6._id, paymentPort: okPort, nowUtcMs: T0 + 400 }),
    requestWeaverExit(db, { weaverId: wB6._id, paymentPort: okPort, nowUtcMs: T0 + 400 }),
  ]);
  const exitOk = exitRace.filter((r): r is PromiseFulfilledResult<{ refundedFen: any; wxRefundId?: string }> => r.status === "fulfilled");
  const exitErr = exitRace.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.deepEqual([exitOk.length, exitErr.length, exitErr[0]?.reason?.code], [1, 1, ERROR_CODES.CAS_CONFLICT]);
  assert.deepEqual([exitOk[0]!.value.refundedFen, refundCalls, (await db.get<UserDoc>(COLLECTIONS.USERS, wB6._id))?.exitStatus, (await reconcileWeaverAccount(db, wB6._id)).ok], [WEAVER_DEPOSIT_FEN, 1, "exited", true]);
  assert.deepEqual([(await requestWeaverExit(db, { weaverId: wB6._id, paymentPort: okPort, nowUtcMs: T0 + 500 })).refundedFen, refundCalls], [ZERO_FEN, 1]);
});

test("Defect #1 regression: confirmSettlementBatchPaid vs voidSettlementBatch race and confirming crash-recovery", async () => {
  const card = encryptBankCard("6214830012348821", TEST_BANK_KEY);
  const seedPayee = async (db: InMemoryDb, wid: string, pid: string, name: string, bank: string, amt: number) => {
    await db.put(COLLECTIONS.USERS, mkWeaver(wid, { realName: name, bankName: bank, bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));
    await putMany(db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { assignedWeaverId: wid, status: "settled_ready", reviewMode: "skip", shippedAt: T0 - 9 * DAY_MS, signedAt: T0 - 8 * DAY_MS, settleEligibleAt: T0 - DAY_MS })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { status: "signed", pickedUpAt: T0 - 9 * DAY_MS })],
    ]);
    await accrueSettledPackage(db, { packageId: pid, weaverId: wid, craftFeeFen: asFen(amt), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 });
  };
  const db1 = new InMemoryDb();
  await seedPayee(db1, "usr_race_w1", "pkg_race_1", "林芳", "招行", 2800);
  const exp1 = await createSettlementBatchAndExportBankCsv(db1, T0, TEST_BANK_KEY);
  const [cRes, vRes] = await Promise.allSettled([confirmSettlementBatchPaid(db1, exp1.batchId, T0 + 10), voidSettlementBatch(db1, { batchId: exp1.batchId, reason: "同时点作废", now: T0 + 11 })]);
  assert.deepEqual([cRes.status, vRes.status, (vRes as PromiseRejectedResult).reason?.code, (await db1.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(exp1.batchId)))?.status, (await reconcileAllWeaverAccounts(db1)).ok], ["fulfilled", "rejected", ERROR_CODES.INVALID_STATE_TRANSITION, "paid", true]);
  const db2 = new InMemoryDb();
  await seedPayee(db2, "usr_race_w2", "pkg_race_2", "沈巧", "工行", 3200);
  const exp2 = await createSettlementBatchAndExportBankCsv(db2, T0, TEST_BANK_KEY);
  await voidSettlementBatch(db2, { batchId: exp2.batchId, reason: "银行未汇出", now: T0 + 1 });
  await assert.rejects(() => confirmSettlementBatchPaid(db2, exp2.batchId, T0 + 2), (err: any) => err?.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  assert.deepEqual([(await db2.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.eventType === "payout")).length, (await db2.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_race_w2")))?.payableBalanceFen, (await createSettlementBatchAndExportBankCsv(db2, T0 + 3, TEST_BANK_KEY)).totalAmountFen], [0, asFen(3200), asFen(3200)]);
  const h = createHarness();
  await seedPayee(h.db, "usr_rec_1", "pkg_rec_1", "赵一", "招行", 2800);
  await seedPayee(h.db, "usr_rec_2", "pkg_rec_2", "钱二", "工行", 3200);
  const exp3 = await createSettlementBatchAndExportBankCsv(h.db, T0, h.bankKey);
  await patchDoc(h.db, COLLECTIONS.SETTLEMENT_BATCHES, exp3.batchId, (b) => ({ ...b, status: "confirming", confirmingAt: T0 + 100, items: b.items.map((it) => (it.weaverId === "usr_rec_2" ? { ...it, status: "failed" as const, failReason: "退票" } : it)) }));
  assert.ok((await h.admin("admin.overview")).openSettlementBatches.some((b: SettlementBatchDoc) => b._id === exp3.batchId && b.status === "confirming"));
  await assert.rejects(() => voidSettlementBatch(h.db, { batchId: exp3.batchId, reason: "尝试作废confirming", now: T0 + 200 }), (e: any) => e?.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  await assert.rejects(() => createSettlementBatchAndExportBankCsv(h.db, T0 + 300, h.bankKey), (e: any) => e?.code === ERROR_CODES.CAS_CONFLICT);
  await assert.rejects(() => confirmSettlementBatchPaid(h.db, exp3.batchId, T0 + 400, { failedWeaverIds: [asUserId("usr_rec_1")] }), (e: any) => e?.code === ERROR_CODES.CAS_CONFLICT);
  assert.deepEqual(await confirmSettlementBatchPaid(h.db, exp3.batchId, T0 + 500), { paidPayees: 1, failedPayees: 1, settledPackages: 1 });
  assert.deepEqual([(await h.db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(exp3.batchId)))?.status, (await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_rec_2")))?.payableBalanceFen, (await reconcileAllWeaverAccounts(h.db)).ok], ["paid", asFen(3200), true]);
});

test("PR-10b race: accept vs timeout vs cancel/hold/pause produces a unique legal winner with zero Law-5 drift", async () => {
  // 1) accept vs sweep timeout at exact boundary now === expireAt
  const db1 = new InMemoryDb();
  const w1 = mkWeaver("usr_pr10b_r1", { phone: "13961000001", pool: "mp", acceptingOrders: true, consecutiveTimeouts: 0 });
  const ord1 = mkOrder("ord_pr10b_r1");
  const pkg1 = mkPkg("pkg_pr10b_r1", { orderIds: [ord1._id], status: "offered", assignedWeaverId: w1._id, attemptCount: 1 });
  const off1 = mkOffer(dispatchOfferId(pkg1._id, 1), pkg1._id, w1._id, { attemptNo: 1, expireAt: T0 + HOUR_MS });
  await putMany(db1, [[COLLECTIONS.USERS, w1], [COLLECTIONS.ORDERS, ord1], [COLLECTIONS.ORDER_PACKAGES, pkg1], [COLLECTIONS.DISPATCH_OFFERS, off1]]);
  const [accRes, swRes] = await Promise.allSettled([
    respondDispatchOffer(db1, { packageId: pkg1._id, weaverId: w1._id, action: "accept", nowUtcMs: T0 + HOUR_MS }),
    sweepOffersAndStalledPackages(db1, T0 + HOUR_MS),
  ]);
  const finalPkg1 = (await db1.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg1._id))!;
  const finalOff1 = (await db1.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, off1._id))!;
  const finalW1 = (await db1.get<UserDoc>(COLLECTIONS.USERS, w1._id))!;
  if (finalOff1.status === "accepted") {
    assert.deepEqual([accRes.status, finalPkg1.status, finalW1.consecutiveTimeouts], ["fulfilled", "making", 0]);
    assert.equal((swRes as PromiseFulfilledResult<{ timedOutOffers: number }>).value.timedOutOffers, 0);
  } else {
    assert.deepEqual([finalOff1.status, finalPkg1.status, finalW1.consecutiveTimeouts, accRes.status], ["timeout", "waiting_dispatch", 1, "rejected"]);
    assert.equal((accRes as PromiseRejectedResult).reason?.code, ERROR_CODES.CAS_CONFLICT);
  }

  // 2) accept vs holdPackageByAdmin vs setWeaverOrderAcceptance(false)
  const db2 = new InMemoryDb();
  const w2 = mkWeaver("usr_pr10b_r2", { phone: "13961000002", pool: "mp", acceptingOrders: true });
  const ord2 = mkOrder("ord_pr10b_r2");
  const pkg2 = mkPkg("pkg_pr10b_r2", { orderIds: [ord2._id], status: "offered", assignedWeaverId: w2._id, attemptCount: 1 });
  const off2 = mkOffer(dispatchOfferId(pkg2._id, 1), pkg2._id, w2._id, { attemptNo: 1, expireAt: T0 + HOUR_MS });
  await putMany(db2, [[COLLECTIONS.USERS, w2], [COLLECTIONS.ORDERS, ord2], [COLLECTIONS.ORDER_PACKAGES, pkg2], [COLLECTIONS.DISPATCH_OFFERS, off2]]);
  await Promise.allSettled([
    respondDispatchOffer(db2, { packageId: pkg2._id, weaverId: w2._id, action: "accept", nowUtcMs: T0 + 100 }),
    holdPackageByAdmin(db2, { packageId: pkg2._id, reason: "风控暂挂", nowUtcMs: T0 + 100 }),
    setWeaverOrderAcceptance(db2, { weaverId: w2._id, acceptingOrders: false, nowUtcMs: T0 + 100 }),
  ]);
  const finalPkg2 = (await db2.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg2._id))!;
  const finalOff2 = (await db2.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, off2._id))!;
  if (finalOff2.status === "accepted") assert.equal(finalPkg2.status, "making");
  else {
    assert.equal(finalOff2.status, "cancelled");
    assert.ok(finalPkg2.status === "manual_hold" || finalPkg2.status === "waiting_dispatch");
  }

  // 3) reject vs sweep timeout at exact boundary now === expireAt
  const db3 = new InMemoryDb();
  const w3 = mkWeaver("usr_pr10b_r3", { phone: "13961000003", pool: "mp", acceptingOrders: true, consecutiveTimeouts: 0 });
  const ord3 = mkOrder("ord_pr10b_r3");
  const pkg3 = mkPkg("pkg_pr10b_r3", { orderIds: [ord3._id], status: "offered", assignedWeaverId: w3._id, attemptCount: 1 });
  const off3 = mkOffer(dispatchOfferId(pkg3._id, 1), pkg3._id, w3._id, { attemptNo: 1, expireAt: T0 + HOUR_MS });
  await putMany(db3, [[COLLECTIONS.USERS, w3], [COLLECTIONS.ORDERS, ord3], [COLLECTIONS.ORDER_PACKAGES, pkg3], [COLLECTIONS.DISPATCH_OFFERS, off3]]);
  await Promise.allSettled([
    respondDispatchOffer(db3, { packageId: pkg3._id, weaverId: w3._id, action: "reject", nowUtcMs: T0 + HOUR_MS }),
    sweepOffersAndStalledPackages(db3, T0 + HOUR_MS),
  ]);
  const finalPkg3 = (await db3.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg3._id))!;
  const finalOff3 = (await db3.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, off3._id))!;
  const finalW3 = (await db3.get<UserDoc>(COLLECTIONS.USERS, w3._id))!;
  assert.equal(finalPkg3.status, "waiting_dispatch");
  assert.ok(finalOff3.status === "rejected" || finalOff3.status === "timeout");
  assert.equal(finalW3.consecutiveTimeouts, finalOff3.status === "timeout" ? 1 : 0);
});

test("PR-10b rollback & stale-round isolation: mid-tx failure leaves zero half-closed offers and old round never revokes new round", async () => {
  const wrapFailOnCol = (inner: InMemoryDb, failCol: string, op: "atomicUpdate" | "insert"): DbAdapter => ({
    get: inner.get.bind(inner), find: inner.find.bind(inner), findWhere: inner.findWhere.bind(inner),
    insert: inner.insert.bind(inner), put: inner.put.bind(inner), atomicUpdate: inner.atomicUpdate.bind(inner), remove: inner.remove.bind(inner),
    transaction: <T>(fn: (tx: TxDbAdapter) => Promise<T>) => inner.transaction(async (realTx) => {
      const faultyTx: TxDbAdapter = {
        isTransaction: true,
        get: realTx.get.bind(realTx),
        put: realTx.put.bind(realTx),
        remove: realTx.remove.bind(realTx),
        transaction: async (cb) => cb(faultyTx),
        insert: async (col, doc) => {
          if (op === "insert" && col === failCol) throw new Error(`INJECTED_${failCol}_INSERT_FAIL`);
          return realTx.insert(col, doc);
        },
        atomicUpdate: async (col, id, guard, mutate) => {
          if (op === "atomicUpdate" && col === failCol) throw new Error(`INJECTED_${failCol}_UPDATE_FAIL`);
          return realTx.atomicUpdate(col, id, guard, mutate);
        },
      };
      return fn(faultyTx);
    }),
  });

  // 1) Mid-tx failure during respondDispatchOffer(reject) and accept: ORDER_PACKAGES update fails AFTER DISPATCH_OFFERS update -> full rollback
  const db = new InMemoryDb();
  const w1 = mkWeaver("usr_pr10b_rb1", { phone: "13961000011", pool: "mp", acceptingOrders: true });
  const w2 = mkWeaver("usr_pr10b_rb2", { phone: "13961000012", pool: "mp", acceptingOrders: true });
  const buyer = mkWeaver("usr_pr10b_buy", { phone: "13961000013", roles: ["buyer"] });
  const ord = mkOrder("ord_pr10b_rb", { buyerUserId: buyer._id });
  const pkg = mkPkg("pkg_pr10b_rb", { orderIds: [ord._id], buyerUserId: buyer._id, status: "offered", assignedWeaverId: w2._id, attemptCount: 2 });
  const offHist = mkOffer(dispatchOfferId(pkg._id, 1), pkg._id, w1._id, { attemptNo: 1, status: "rejected", respondedAt: T0 - 5000 });
  const offCur = mkOffer(dispatchOfferId(pkg._id, 2), pkg._id, w2._id, { attemptNo: 2, status: "pending", expireAt: T0 + HOUR_MS });
  await putMany(db, [
    [COLLECTIONS.USERS, w1], [COLLECTIONS.USERS, w2], [COLLECTIONS.USERS, buyer], [COLLECTIONS.ORDERS, ord],
    [COLLECTIONS.ORDER_PACKAGES, pkg], [COLLECTIONS.DISPATCH_OFFERS, offHist], [COLLECTIONS.DISPATCH_OFFERS, offCur],
  ]);

  await assert.rejects(() => respondDispatchOffer(wrapFailOnCol(db, COLLECTIONS.ORDER_PACKAGES, "atomicUpdate"), { packageId: pkg._id, weaverId: w2._id, action: "reject", nowUtcMs: T0 + 100 }), /INJECTED_orderPackages_UPDATE_FAIL/);
  assert.deepEqual([(await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.status, (await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offCur._id))?.status], ["offered", "pending"]);

  await assert.rejects(() => respondDispatchOffer(wrapFailOnCol(db, COLLECTIONS.ORDER_PACKAGES, "atomicUpdate"), { packageId: pkg._id, weaverId: w2._id, action: "accept", nowUtcMs: T0 + 100 }), /INJECTED_orderPackages_UPDATE_FAIL/);
  assert.deepEqual([(await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.status, (await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offCur._id))?.status], ["offered", "pending"]);

  // 2) Mid-tx failure during requestMpBuyerRefund: REFUNDS insert fails AFTER ORDER_PACKAGES + DISPATCH_OFFERS -> full rollback
  await assert.rejects(() => requestMpBuyerRefund(wrapFailOnCol(db, COLLECTIONS.REFUNDS, "insert"), { orderId: ord._id, buyerUserId: buyer._id, reason: "撤单测试", nowUtcMs: T0 + 100 }), /INJECTED_refunds_INSERT_FAIL/);
  assert.deepEqual([(await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.status, (await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offCur._id))?.status], ["offered", "pending"]);

  // 3) Mid-tx failure during sweepOffersAndStalledPackages: USERS update fails AFTER offer+pkg -> full rollback + quarantine DLQ (BP14-D5)
  const failSweepRes = await sweepOffersAndStalledPackages(wrapFailOnCol(db, COLLECTIONS.USERS, "atomicUpdate"), T0 + HOUR_MS + 1000);
  assert.equal(failSweepRes.timedOutOffers, 0);
  assert.deepEqual([(await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.status, (await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offCur._id))?.status], ["offered", "pending"]);
  assert.equal((await listOpenDeadLetters(db, 20)).some((d) => d.scene === DLQ_INVARIANT_QUARANTINE_SCENE && d.service === "dispatch" && d.operation === "sweep_expired_offer" && d.targetId === offCur._id && d.errorMessage.includes("INJECTED_users_UPDATE_FAIL")), true);

  // 4) Stale round expectedAttemptNo=1 cannot touch active round 2; voluntary release & reassign preserve historical round 1
  await db.transaction(async (tx) => {
    const res = await revokePackageActiveOfferTx(tx, pkg._id, "cancelled", T0 + 200, { expectedAttemptNo: 1 });
    assert.equal(res.revoked, false);
  });
  assert.equal((await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offCur._id))?.status, "pending");

  await respondDispatchOffer(db, { packageId: pkg._id, weaverId: w2._id, action: "accept", nowUtcMs: T0 + 300 });
  assert.equal((await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offCur._id))?.status, "accepted");
  await assert.rejects(() => releaseMakingOrderVoluntarily(wrapFailOnCol(db, COLLECTIONS.ORDER_PACKAGES, "atomicUpdate"), { packageId: pkg._id, weaverId: w2._id, nowUtcMs: T0 + 400 }), /INJECTED_orderPackages_UPDATE_FAIL/);
  assert.deepEqual([(await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.status, (await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offCur._id))?.status], ["making", "accepted"]);

  await releaseMakingOrderVoluntarily(db, { packageId: pkg._id, weaverId: w2._id, nowUtcMs: T0 + 500 });
  assert.deepEqual([
    (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.status,
    (await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offHist._id))?.status,
    (await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offCur._id))?.status,
  ], ["waiting_dispatch", "rejected", "cancelled"]);

  // 5) Reassign manual_hold and weaverResolveEarlyRefundChoice both revoke only current round while preserving history
  const dbRe = new InMemoryDb();
  const wA = mkWeaver("usr_pr10b_a", { phone: "13961000021", pool: "mp", acceptingOrders: true });
  const wB = mkWeaver("usr_pr10b_b", { phone: "13961000022", pool: "mp", acceptingOrders: true });
  const ordA = mkOrder("ord_pr10b_a");
  const pkgHold = mkPkg("pkg_pr10b_hold", { orderIds: [ordA._id], status: "manual_hold", assignedWeaverId: wA._id, attemptCount: 2 });
  const offHold1 = mkOffer(dispatchOfferId(pkgHold._id, 1), pkgHold._id, wB._id, { attemptNo: 1, status: "timeout", respondedAt: T0 - 5000 });
  const offHold2 = mkOffer(dispatchOfferId(pkgHold._id, 2), pkgHold._id, wA._id, { attemptNo: 2, status: "accepted", respondedAt: T0 - 2000 });
  const ordE = mkOrder("ord_pr10b_e");
  const pkgEarly = mkPkg("pkg_pr10b_early", { orderIds: [ordE._id], status: "making", assignedWeaverId: wA._id, attemptCount: 2, earlyRefundPendingAt: T0 });
  const offEarly1 = mkOffer(dispatchOfferId(pkgEarly._id, 1), pkgEarly._id, wB._id, { attemptNo: 1, status: "rejected", respondedAt: T0 - 5000 });
  const offEarly2 = mkOffer(dispatchOfferId(pkgEarly._id, 2), pkgEarly._id, wA._id, { attemptNo: 2, status: "accepted", respondedAt: T0 - 2000 });
  await putMany(dbRe, [
    [COLLECTIONS.USERS, wA], [COLLECTIONS.USERS, wB], [COLLECTIONS.ORDERS, ordA], [COLLECTIONS.ORDERS, ordE],
    [COLLECTIONS.ORDER_PACKAGES, pkgHold], [COLLECTIONS.DISPATCH_OFFERS, offHold1], [COLLECTIONS.DISPATCH_OFFERS, offHold2],
    [COLLECTIONS.ORDER_PACKAGES, pkgEarly], [COLLECTIONS.DISPATCH_OFFERS, offEarly1], [COLLECTIONS.DISPATCH_OFFERS, offEarly2],
  ]);
  const reRes = await reassignManualHoldPackage(dbRe, { packageId: pkgHold._id, targetWeaverId: wB._id, nowUtcMs: T0 + 1000 });
  assert.deepEqual([
    reRes.package.attemptCount,
    reRes.offer?._id,
    (await dbRe.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offHold1._id))?.status,
    (await dbRe.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offHold2._id))?.status,
    (await dbRe.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(pkgHold._id, 3)))?.status,
  ], [3, dispatchOfferId(pkgHold._id, 3), "timeout", "cancelled", "pending"]);
  await weaverResolveEarlyRefundChoice(dbRe, { packageId: pkgEarly._id, weaverId: wA._id, choice: "release_new", nowUtcMs: T0 + 1000 });
  assert.deepEqual([
    (await dbRe.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgEarly._id))?.status,
    (await dbRe.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offEarly1._id))?.status,
    (await dbRe.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offEarly2._id))?.status,
  ], ["cancelled_full", "rejected", "cancelled"]);
});

test("PR-12a race: unpaid close vs pay webhook never double-unlocks stock, clears reservedStockDocId, and keeps payment/order/ledger consistent", async () => {
  // Run concurrent race across both orderings (sweep-first vs pay-first)
  for (let round = 0; round < 2; round++) {
    const db = new InMemoryDb();
    await seedCatalog(db, { now: T0, products: true });
    const weaver = mkWeaver("usr_w_12a_r", { phone: "13971000001", pool: "mp", acceptingOrders: true, dailyCapacityMin: 300 });
    const buyer = mkWeaver("usr_b_12a_r", { phone: "13971000002", roles: ["buyer"], buyerOpenid: "oid_b_12a_r" });
    const stock = mkStock(weaver._id, "TZ-SASA-01", { availableQty: 1, items: [{ sourceType: "premade_quota", createdAt: T0 - DAY_MS }] });
    await putMany(db, [
      [COLLECTIONS.USERS, weaver],
      [COLLECTIONS.USERS, buyer],
      [COLLECTIONS.ADDRESSES, mkAddr("addr_b_12a_r", buyer._id, "buyer_recv")],
      [COLLECTIONS.WEAVER_STOCK, stock],
    ]);
    const created = await createMpBuyerOrder(db, {
      buyerUserId: buyer._id, productId: "prod_rs_01", receiverAddrId: "addr_b_12a_r", qty: 1, mchId: "MCH_PROD", nowUtcMs: T0,
    });
    assert.equal(created.order.reservedStockDocId, stock._id);
    const tClose = T0 + 30 * MINUTE_MS;

    const tasks = round === 0
      ? [
          sweepExpiredUnpaidOrders(db, tClose),
          handleWxPaySuccessWebhook(db, { orderId: created.order._id, wxTransactionId: "WX_RACE_12A", nowUtcMs: tClose }),
        ]
      : [
          handleWxPaySuccessWebhook(db, { orderId: created.order._id, wxTransactionId: "WX_RACE_12A", nowUtcMs: tClose }),
          sweepExpiredUnpaidOrders(db, tClose),
        ];
    await Promise.all(tasks);

    // Repeat both operations after race settles: neither may double-unlock or double-post
    const sweepRepeat = await sweepExpiredUnpaidOrders(db, tClose + MINUTE_MS);
    const payRepeat = await handleWxPaySuccessWebhook(db, { orderId: created.order._id, wxTransactionId: "WX_RACE_12A_DUP", nowUtcMs: tClose + MINUTE_MS });
    assert.deepEqual([sweepRepeat.closedOrders, sweepRepeat.releasedStockUnits, payRepeat.alreadyProcessed], [0, 0, true]);

    const ord = (await db.get<OrderDoc>(COLLECTIONS.ORDERS, created.order._id))!;
    const pay = (await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, created.payment._id))!;
    const stk = (await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stock._id))!;
    const pkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.orderIds.includes(created.order._id));
    const payLedgers = await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e._id === ledgerKeyPay(created.order._id));
    assert.deepEqual([ord.status, pay.status, pay.wxTransactionId, pkgs.length, payLedgers.length, stk.availableQty + stk.reservedQty], ["paid", "paid", "WX_RACE_12A", 1, 1, 1]);
    if (pkgs[0]!.status === "manual_hold") {
      // Sweep won first -> late pay recovered into manual_hold, stock released ONCE and reservedStockDocId cleared
      assert.deepEqual([ord.reservedStockDocId, stk.availableQty, stk.reservedQty, pkgs[0]!.isReadyStockReuse], [undefined, 1, 0, false]);
    } else {
      // Pay won first -> normal ready_stock dispatch, stock committed ONCE (paid: true)
      assert.deepEqual([pkgs[0]!.status, stk.availableQty, stk.reservedQty, stk.reservations[0]?.paid], ["waiting_dispatch", 0, 1, true]);
    }
  }
});

test("PR-12a race: refund timeout re-query converges with concurrent REFUND.SUCCESS webhook without double refund, double stock release, or spurious alerts", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0, products: true });
  const weaver = mkWeaver("usr_w_12a_ref", { phone: "13971000011", pool: "mp", acceptingOrders: true, dailyCapacityMin: 300 });
  const buyer = mkWeaver("usr_b_12a_ref", { phone: "13971000012", roles: ["buyer"], buyerOpenid: "oid_b_12a_ref" });
  const stock = mkStock(weaver._id, "TZ-SASA-01", { availableQty: 1, items: [{ sourceType: "premade_quota", createdAt: T0 - DAY_MS }] });
  await putMany(db, [
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.USERS, buyer],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_b_12a_ref", buyer._id, "buyer_recv")],
    [COLLECTIONS.WEAVER_STOCK, stock],
  ]);
  const created = await createMpBuyerOrder(db, { buyerUserId: buyer._id, productId: "prod_rs_01", receiverAddrId: "addr_b_12a_ref", qty: 1, mchId: "MCH_PROD", nowUtcMs: T0 });
  await handleWxPaySuccessWebhook(db, { orderId: created.order._id, wxTransactionId: "WX_12A_REF_1", nowUtcMs: T0 + 100 });

  // 1) Pre-dispatch refund times out ambiguously -> RefundDoc stays refunding, stock released ONCE
  let initiateCalls = 0, queryCalls = 0;
  let queryMode: "PROCESSING" | "SUCCESS" = "PROCESSING";
  const flakyPayPort = {
    async initiateRefund() { initiateCalls++; throw new Error("ETIMEDOUT"); },
    async queryRefund() {
      queryCalls++;
      return queryMode === "PROCESSING"
        ? { status: "PROCESSING" as const, wxRefundId: "WX_REF_12A_STUCK" }
        : { status: "SUCCESS" as const, wxRefundId: "WX_REF_12A_STUCK" };
    },
  };
  await assert.rejects(() => requestMpBuyerRefund(db, { orderId: created.order._id, buyerUserId: buyer._id, reason: "拍错了", paymentPort: flakyPayPort, nowUtcMs: T0 + 200 }), /ETIMEDOUT/);
  const refsAfterTimeout = await db.find<RefundDoc>(COLLECTIONS.REFUNDS, (r) => r.orderId === created.order._id);
  const stkAfterTimeout = (await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stock._id))!;
  assert.deepEqual([initiateCalls, refsAfterTimeout.length, refsAfterTimeout[0]!.status, stkAfterTimeout.availableQty, stkAfterTimeout.reservedQty], [1, 1, "refunding", 1, 0]);

  // 2) First watchdog reconcile queries PROCESSING -> does NOT call initiateRefund again, keeps refunding
  const rProc = await reconcileStuckRefundingDocs(db, flakyPayPort, T0 + 10 * MINUTE_MS);
  assert.deepEqual([rProc.stillProcessing, rProc.completed, initiateCalls, queryCalls], [1, 0, 1, 1]);

  // 3) Next watchdog reconcile (queryRefund=SUCCESS) races concurrently with REFUND.SUCCESS webhook -> converges cleanly
  queryMode = "SUCCESS";
  const refId = refsAfterTimeout[0]!._id;
  const [recRes, whRes] = await Promise.all([
    reconcileStuckRefundingDocs(db, flakyPayPort, T0 + 15 * MINUTE_MS),
    resolvePendingRefundByAdmin(db, { refundId: refId, adminUserId: "wxpay_refund_webhook", approve: true, paymentPort: flakyPayPort, confirmedFromWebhook: true, wxRefundIdHint: "WX_REF_12A_STUCK", nowUtcMs: T0 + 15 * MINUTE_MS }),
  ]);
  assert.deepEqual([recRes.errors.length, recRes.completed, whRes.status, initiateCalls], [0, 1, "succeeded", 1]);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, created.order._id))?.status, "refunded");
  assert.equal((await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === refId)).length, 1);
  const stkFinal = (await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stock._id))!;
  assert.deepEqual([stkFinal.availableQty, stkFinal.reservedQty], [1, 0]);
  assert.equal(await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_wx_refund_reconcile_${refId}`)), null);
  assert.equal((await db.find(COLLECTIONS.CONFIG, (d) => d._id.startsWith("dlq:"))).length, 0);
});

test("PR-12a review: closeUnpaidOrderWithStockRelease aborts when payment is already paid & failed refund completes via webhook", async () => {
  const db = new InMemoryDb();
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_12a_rev", phone: "13930000125", nowUtcMs: T0 })).user;
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_12a_rev", phone: "13930000126", nowUtcMs: T0 })).user;
  const stock = mkStock(weaver._id, "TZ-SASA-01", {
    availableQty: 0, reservedQty: 1,
    items: [{ sourceType: "premade_quota", createdAt: T0 - DAY_MS }],
    reservations: [{ orderId: asOrderId("ord_12a_paid_pay"), qty: 1, expireAt: T0 + 15 * MINUTE_MS }],
  });
  await putMany(db, [
    [COLLECTIONS.WEAVER_STOCK, stock],
    [COLLECTIONS.ORDERS, mkOrder("ord_12a_paid_pay", { buyerUserId: buyer._id, status: "unpaid", paymentId: paymentId("ord_12a_paid_pay"), reservedStockDocId: stock._id, createdAt: T0 })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_12a_paid_pay", { buyerUserId: buyer._id, status: "paid", wxTransactionId: "WX_ALREADY_PAID", paidAt: T0 + 10 })],
  ]);

  // 1) Payment already paid -> closeUnpaidOrderWithStockRelease throws CAS_CONFLICT and rolls back order + stock
  await assert.rejects(
    () => closeUnpaidOrderWithStockRelease(db, { orderId: asOrderId("ord_12a_paid_pay"), reservedStockDocId: stock._id, nowUtcMs: T0 + HOUR_MS }),
    (err: unknown) => err instanceof Error && /支付单关闭并发冲突/.test(err.message),
  );
  const ordAfter = (await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_12a_paid_pay")))!;
  const stkAfter = (await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stock._id))!;
  assert.deepEqual([ordAfter.status, ordAfter.reservedStockDocId, stkAfter.availableQty, stkAfter.reservedQty], ["unpaid", stock._id, 0, 1]);

  // 2) Failed non-deposit refund confirmed by REFUND.SUCCESS webhook transitions failed -> refunding -> succeeded
  await putMany(db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_12a_fail_ref", { buyerUserId: buyer._id, status: "paid", totalPaidFen: asFen(19900) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_12a_fail_ref", { orderIds: ["ord_12a_fail_ref"], buyerUserId: buyer._id, assignedWeaverId: weaver._id, status: "cancelled_made" })],
    [COLLECTIONS.REFUNDS, mkRefund("ref_12a_fail_wh", "ord_12a_fail_ref", "pkg_12a_fail_ref", { trigger: "buyer_in_making", status: "failed", amountFen: asFen(19900), weaverCraftPolicy: "forfeit_craft_only" })],
  ]);
  let gwCalls = 0;
  const doneRef = await resolvePendingRefundByAdmin(db, {
    refundId: "ref_12a_fail_wh",
    adminUserId: "wxpay_refund_webhook",
    approve: true,
    confirmedFromWebhook: true,
    wxRefundIdHint: "WX_REF_FAIL_OK",
    paymentPort: { async initiateRefund() { gwCalls++; return { wxRefundId: "SHOULD_NOT_CALL", status: "SUCCESS" }; } },
    nowUtcMs: T0 + HOUR_MS,
  });
  assert.deepEqual([doneRef.status, doneRef.wxRefundId, gwCalls], ["succeeded", "WX_REF_FAIL_OK", 0]);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_12a_fail_ref")))?.status, "refunded");
  assert.equal((await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === "ref_12a_fail_wh")).length, 1);
});

test("PR-08a race: concurrent short-code allocation is strictly unique and existing weaverNo is immutable across funnel & catalogAdmin", async () => {
  const db = new InMemoryDb();
  const baseTs = Date.UTC(2026, 10, 20, 4, 0, 0);
  const weaverIds = Array.from({ length: 8 }, (_, i) => asUserId(`usr_pr08a_seq_${i}`));
  for (let i = 0; i < weaverIds.length; i++) {
    const uid = weaverIds[i]!;
    await putMany(db, [
      [COLLECTIONS.USERS, mkWeaver(uid, { phone: `1397000001${i}`, funnelStage: "pending_contract", weaverNo: undefined, pool: undefined, doudianShopId: undefined, doudianAddrSyncState: undefined, acceptingOrders: false, cityQuotaKey: "浙江省-杭州市", regionCode: "jzh" })],
      [COLLECTIONS.ADDRESSES, mkAddr(`addr_pr08a_seq_${i}`, uid, "weaver_send", { province: "浙江省", city: "杭州市" })],
      [COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(uid, { stage: "pending_contract", sampleShippingMode: "auto_pickup", version: 1 })],
    ]);
  }
  const signed = await Promise.all(weaverIds.map((uid) => signContractAndApproveWeaver(db, { userId: uid, nowUtcMs: baseTs })));
  const allocatedCodes = signed.map((u) => u.weaverNo!);
  assert.equal(new Set(allocatedCodes).size, 8, `all 8 concurrent allocations must be unique: ${allocatedCodes.join(",")}`);
  assert.equal(allocatedCodes.some((c) => c.includes("4")), false, "allocated short codes must skip digit 4");
  assert.deepEqual([...allocatedCodes].sort(), ["ZJ26101", "ZJ26102", "ZJ26103", "ZJ26105", "ZJ26106", "ZJ26107", "ZJ26108", "ZJ26109"]);
  for (const u of signed) {
    const resDoc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `weaverNo_${u.weaverNo}`);
    assert.equal(resDoc?.ownerUserId, u._id, `reservation owner must match ${u._id}`);
  }
  const seqDoc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "weaverSeq_ZJ26");
  assert.equal(seqDoc?.lastSeq, 109);

  const expRace = await Promise.allSettled([
    upsertWeaverProfileService(db, { userId: asUserId("usr_pr08a_exp_a"), phone: "13970000101", realName: "显式甲", weaverNo: "ZJ26777", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "显式路1号" } }, { now: baseTs + 10 }),
    upsertWeaverProfileService(db, { userId: asUserId("usr_pr08a_exp_b"), phone: "13970000102", realName: "显式乙", weaverNo: "ZJ26777", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "显式路2号" } }, { now: baseTs + 10 }),
  ]);
  const expWins = expRace.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof upsertWeaverProfileService>>> => r.status === "fulfilled");
  const expErrs = expRace.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.deepEqual([expWins.length, expErrs.length, expErrs[0]?.reason?.code], [1, 1, ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY]);
  const winnerId = expWins[0]!.value.user._id;
  assert.equal((await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "weaverNo_ZJ26777"))?.ownerUserId, winnerId);

  const existingWeaver = signed[0]!;
  await assert.rejects(
    () => upsertWeaverProfileService(db, { userId: existingWeaver._id, phone: existingWeaver.phone, realName: "改名不改号", weaverNo: "ZJ26888", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "改号路1号" } }, { now: baseTs + 20 }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, existingWeaver._id))?.weaverNo, existingWeaver.weaverNo);
  assert.equal(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "weaverNo_ZJ26888"), null, "rejected change must not leak reservation");

  const reapplyUid = asUserId("usr_pr08a_reapply");
  await putMany(db, [
    [COLLECTIONS.USERS, mkWeaver(reapplyUid, { phone: "13970000188", funnelStage: "pending_contract", exitStatus: "exited", weaverNo: "ZJ26655", pool: undefined, doudianShopId: undefined, doudianAddrSyncState: undefined, acceptingOrders: false, cityQuotaKey: "浙江省-杭州市", regionCode: "jzh" })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr08a_reapply", reapplyUid, "weaver_send", { province: "浙江省", city: "杭州市" })],
    [COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(reapplyUid, { stage: "pending_contract", sampleShippingMode: "auto_pickup", version: 1 })],
  ]);
  await assert.rejects(
    () => signContractAndApproveWeaver(db, { userId: reapplyUid, weaverNo: "ZJ26889", nowUtcMs: baseTs + 30 }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  assert.equal(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "weaverNo_ZJ26889"), null, "rejected funnel override must not leak reservation");
  const kept = await signContractAndApproveWeaver(db, { userId: reapplyUid, nowUtcMs: baseTs + 40 });
  assert.equal(kept.weaverNo, "ZJ26655", "re-signing without explicit weaverNo keeps existing code");
  assert.equal((await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "weaverSeq_ZJ26"))?.lastSeq, 109, "re-signing existing code must not advance sequence");

  const raceUid = asUserId("usr_pr08a_same_race");
  await putMany(db, [
    [COLLECTIONS.USERS, mkWeaver(raceUid, { phone: "13970000199", funnelStage: "pending_contract", weaverNo: undefined, pool: undefined, doudianShopId: undefined, doudianAddrSyncState: undefined, acceptingOrders: false, cityQuotaKey: "浙江省-杭州市", regionCode: "jzh" })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr08a_same_race", raceUid, "weaver_send", { province: "浙江省", city: "杭州市" })],
    [COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(raceUid, { stage: "pending_contract", sampleShippingMode: "auto_pickup", version: 1 })],
  ]);
  await Promise.allSettled([
    upsertWeaverProfileService(db, { userId: raceUid, phone: "13970000199", realName: "同号竞态", weaverNo: "ZJ26890", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "同号路1号" } }, { now: baseTs + 50 }),
    signContractAndApproveWeaver(db, { userId: raceUid, nowUtcMs: baseTs + 50 }),
  ]);
  const raceUser = (await db.get<UserDoc>(COLLECTIONS.USERS, raceUid))!;
  assert.ok(raceUser.weaverNo === "ZJ26890" || raceUser.weaverNo === "ZJ26110", `unexpected raced weaverNo: ${raceUser.weaverNo}`);
  const raceRes = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `weaverNo_${raceUser.weaverNo}`);
  assert.equal(raceRes?.ownerUserId, raceUid);
  if (raceUser.weaverNo === "ZJ26110") {
    assert.equal(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "weaverNo_ZJ26890"), null, "losing explicit code must not leave orphan reservation");
  }

  const lowerUid = asUserId("usr_pr08a_lower");
  await putMany(db, [
    [COLLECTIONS.USERS, mkWeaver(lowerUid, { phone: "13970000171", weaverNo: "zj26911", pool: "mp", updatedAt: baseTs + 5000 })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr08a_lower", lowerUid, "weaver_send", { province: "浙江省", city: "杭州市" })],
  ]);
  const lowerEdited = await upsertWeaverProfileService(db, {
    userId: lowerUid, phone: "13970000171", realName: "大小写归一化", weaverNo: "zj26911", pool: "mp",
    sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "归一路径1号" },
  }, { now: baseTs + 60 });
  assert.equal(lowerEdited.user.weaverNo, "ZJ26911");
  assert.equal((await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "weaverNo_ZJ26911"))?.ownerUserId, lowerUid);
  assert.equal(lowerEdited.user.updatedAt, baseTs + 5000, "updatedAt must stay monotonic");
  const monoPatch = await patchUserFieldsAtomic(db, lowerUid, () => ({ updatedAt: baseTs + 10 }), { nowUtcMs: baseTs + 20 });
  assert.equal(monoPatch.doc?.updatedAt, baseTs + 5000, "explicit stale delta.updatedAt must not regress updatedAt");

  const db999 = new InMemoryDb();
  const uid999 = asUserId("usr_pr08a_seq999");
  await putMany(db999, [
    [COLLECTIONS.CONFIG, { _id: "weaverSeq_ZJ26", lastSeq: 998, value: { lastSeq: 998 }, updatedAt: baseTs }],
    [COLLECTIONS.USERS, mkWeaver(uid999, { phone: "13970000198", funnelStage: "pending_contract", weaverNo: undefined, pool: undefined, doudianShopId: undefined, doudianAddrSyncState: undefined, acceptingOrders: false, cityQuotaKey: "浙江省-杭州市", regionCode: "jzh", updatedAt: baseTs + 9000 })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr08a_999", uid999, "weaver_send", { province: "浙江省", city: "杭州市" })],
    [COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(uid999, { stage: "pending_contract", sampleShippingMode: "auto_pickup", version: 1 })],
  ]);
  const dup999 = await Promise.allSettled([
    signContractAndApproveWeaver(db999, { userId: uid999, nowUtcMs: baseTs + 100 }),
    signContractAndApproveWeaver(db999, { userId: uid999, nowUtcMs: baseTs + 100 }),
  ]);
  const ok999 = dup999.filter((r): r is PromiseFulfilledResult<UserDoc> => r.status === "fulfilled");
  const err999 = dup999.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.deepEqual([ok999.length, err999.length, ok999[0]?.value.weaverNo, ok999[0]?.value.updatedAt, err999[0]?.reason?.code], [1, 1, "ZJ26999", baseTs + 9000, ERROR_CODES.CAS_CONFLICT]);
});

test("PR-08a race: upsertWeaverProfileService atomic patch preserves concurrent QC, completion, penalty, bank-card, and login-bind fields", async () => {
  const db = new InMemoryDb();
  const baseTs = Date.UTC(2026, 10, 20, 6, 0, 0);
  const wId = asUserId("usr_pr08a_conc");
  await putMany(db, [
    [COLLECTIONS.USERS, mkWeaver(wId, {
      phone: "13970000201", weaverOpenid: "oid_w_pr08a_conc", weaverNo: "ZJ26501", realName: "林原名",
      pool: "mp", acceptingOrders: true, dailyCapacityMin: 300, creditScore: 100, completedOrderCount: 19,
      qcTier: "sampled", speedFactor: 1.0, savedYarnDraft: { "YARN-WHITE-01": 2 }, carrierNoShowCounts: { zhongtong: 1 },
    })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr08a_conc", wId, "weaver_send", { province: "浙江省", city: "杭州市" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr08a_ship", { channel: "mp_wechat", poolTarget: "mp", assignedWeaverId: wId, status: "ready_to_ship", acceptedAt: baseTs - 2 * HOUR_MS, totalMin: 60 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr08a_qc", { channel: "mp_wechat", poolTarget: "mp", assignedWeaverId: wId, status: "making", queueSeq: 1, reviewMode: "required" })],
  ]);
  const reviewer = await upsertReviewerAccount(db, { username: "rev_pr08a_race", displayName: "竞态盲审", password: "Password123!", nowUtcMs: baseTs });
  const subQc = await submitFinishedWork(db, {
    packageId: asPackageId("pkg_pr08a_qc"), weaverId: wId,
    photoSlots: { frontOnScaleCard: "cloud://pr08a/f.jpg", sidePlumpness: "cloud://pr08a/s.jpg" },
    imageHashes: ["h_pr08a_f", "h_pr08a_s"], nowUtcMs: baseTs + 100,
  });

  let injected = false;
  const interleavedDb: DbAdapter = new Proxy(db, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (prop === "transaction") {
        return async <T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> => {
          if (!injected) {
            injected = true;
            await applyShippedWeaverStatsBatch(db, [{ pkg: (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_pr08a_ship")))!, shippedAtMs: baseTs + 200, resetCarrier: "zhongtong" }]);
            await submitReviewerDecision(db, { reviewId: subQc.reviewId!, reviewerId: reviewer._id, verdict: "reject", partTags: ["五官歪斜"], dwellMs: 2500, nowUtcMs: baseTs + 300 });
            await adminManageWeaverStatus(db, { userId: wId, creditScore: 85, penaltyPauseUntil: baseTs + DAY_MS, now: baseTs + 400 });
            await bindWeaverBankCard(db, { weaverId: wId, realName: "林原名", bankName: "招商银行", bankCardNo: "6214830012345678", bankCryptoSecret: TEST_BANK_KEY, nowUtcMs: baseTs + 500 });
            await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_pr08a_conc", unionid: "uid_pr08a_conc", phone: "13970000201", nowUtcMs: baseTs + 600 });
          }
          return target.transaction(fn);
        };
      }
      return value.bind(target);
    },
  });

  const updated = await upsertWeaverProfileService(interleavedDb, {
    userId: wId, phone: "13970000201", realName: "林新名", weaverNo: "ZJ26501", pool: "mp",
    sendAddress: { province: "浙江省", city: "杭州市", district: "滨江区", detail: "新地址88号" },
  }, { now: baseTs + 700 });

  assert.equal(injected, true);
  assert.equal(updated.user.realName, "林新名", "profile update must apply realName");
  assert.equal(updated.address.detail, "新地址88号", "profile update must apply address");
  assert.equal(updated.user.completedOrderCount, 20, "concurrent shipped completion count must survive profile update");
  assert.equal(updated.user.carrierNoShowCounts?.zhongtong, 0, "concurrent carrierNoShow reset must survive profile update");
  assert.equal(updated.user.qcTier, "required", "concurrent QC reject tier must survive profile update");
  assert.equal(updated.user.qcRejectCooldownOrders, 3, "concurrent QC reject cooldown must survive profile update");
  assert.equal(updated.user.creditScore, 85, "concurrent penalty creditScore must survive profile update when creditScore omitted");
  assert.equal(updated.user.penaltyPauseUntil, baseTs + DAY_MS, "concurrent penaltyPauseUntil must survive profile update");
  assert.equal(updated.user.bankName, "招商银行", "concurrent bankName bind must survive profile update");
  assert.equal(updated.user.bankCardLast4, "5678", "concurrent bankCardLast4 bind must survive profile update");
  assert.ok(updated.user.bankCardEncrypted, "concurrent bankCardEncrypted bind must survive profile update");
  assert.equal(updated.user.verifyLevel, "payee", "concurrent verifyLevel upgrade must not be downgraded");
  assert.equal(updated.user.buyerOpenid, "oid_b_pr08a_conc", "concurrent buyerOpenid login merge must survive");
  assert.equal(updated.user.unionid, "uid_pr08a_conc", "concurrent unionid login merge must survive");
  assert.deepEqual([...updated.user.roles].sort(), ["buyer", "weaver"], "concurrent buyer role merge must survive");
  assert.deepEqual(updated.user.savedYarnDraft, { "YARN-WHITE-01": 2 }, "savedYarnDraft must survive profile update");

  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr08a_ship2", { channel: "mp_wechat", poolTarget: "mp", assignedWeaverId: wId, status: "ready_to_ship", acceptedAt: baseTs - HOUR_MS, totalMin: 60 }));
  const pkg2 = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_pr08a_ship2")))!;
  const [profRes] = await Promise.all([
    upsertWeaverProfileService(db, { userId: wId, phone: "13970000201", realName: "林并发名", weaverNo: "ZJ26501", pool: "mp", dailyCapacityMin: 420, sendAddress: { province: "浙江省", city: "杭州市", district: "滨江区", detail: "并发路99号" } }, { now: baseTs + 800 }),
    applyShippedWeaverStatsBatch(db, [{ pkg: pkg2, shippedAtMs: baseTs + 810 }]),
  ]);
  assert.equal(profRes.user.weaverNo, "ZJ26501");
  const finalUser = (await db.get<UserDoc>(COLLECTIONS.USERS, wId))!;
  assert.deepEqual(
    [finalUser.realName, finalUser.dailyCapacityMin, finalUser.completedOrderCount, finalUser.qcRejectCooldownOrders, finalUser.qcTier],
    ["林并发名", 420, 21, 2, "required"],
  );

  const dbInter = new InMemoryDb();
  const signBankUid = asUserId("usr_pr08a_sign_bank");
  await putMany(dbInter, [
    [COLLECTIONS.USERS, mkWeaver(signBankUid, { phone: "13970000301", funnelStage: "pending_contract", weaverNo: undefined, pool: undefined, doudianShopId: undefined, doudianAddrSyncState: undefined, acceptingOrders: false, cityQuotaKey: "浙江省-杭州市", regionCode: "jzh" })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr08a_sb", signBankUid, "weaver_send", { province: "浙江省", city: "杭州市" })],
    [COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(signBankUid, { stage: "pending_contract", sampleShippingMode: "auto_pickup", version: 1 })],
  ]);
  const signP = signContractAndApproveWeaver(dbInter, { userId: signBankUid, nowUtcMs: baseTs + 100 });
  for (let i = 0; i < 12; i++) await Promise.resolve();
  const bankP = bindWeaverBankCard(dbInter, { weaverId: signBankUid, realName: "林绑卡", bankName: "招商银行", bankCardNo: "6214830012345678", bankCryptoSecret: TEST_BANK_KEY, nowUtcMs: baseTs + 110 });
  const [signedUser, boundBank] = await Promise.all([signP, bankP]);
  assert.equal(boundBank.bankCardLast4, "5678");
  assert.equal(signedUser.bankCardLast4, "5678");
  assert.ok(signedUser.weaverNo?.startsWith("ZJ26"));

  const shopRaceUid = asUserId("usr_pr08a_shop_race");
  await putMany(dbInter, [
    [COLLECTIONS.USERS, mkWeaver(shopRaceUid, { phone: "13970000302", funnelStage: "pending_contract", weaverNo: undefined, pool: undefined, doudianShopId: undefined, doudianAddrSyncState: undefined, acceptingOrders: false, cityQuotaKey: "浙江省-杭州市", regionCode: "jzh" })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr08a_shop_race", shopRaceUid, "weaver_send", { province: "浙江省", city: "杭州市" })],
    [COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(shopRaceUid, { stage: "pending_contract", sampleShippingMode: "auto_pickup", version: 1 })],
  ]);
  let shopInjected = false;
  const shopProxyDb = new Proxy(dbInter, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);
      if (typeof val !== "function") return val;
      if (prop === "transaction") {
        return async <T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> => {
          if (!shopInjected) {
            shopInjected = true;
            await upsertWeaverProfileService(dbInter, {
              userId: shopRaceUid, phone: "13970000302", realName: "林二店", weaverNo: "ZJ26891", pool: "live",
              doudianShopId: "D2", doudianAddrSyncState: "synced", sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "二店路1号" },
            }, { now: baseTs + 50 });
          }
          return target.transaction(fn);
        };
      }
      return val.bind(target);
    },
  });
  const shopSigned = await signContractAndApproveWeaver(shopProxyDb, { userId: shopRaceUid, nowUtcMs: baseTs + 100 });
  assert.deepEqual([shopSigned.weaverNo, shopSigned.doudianShopId, shopSigned.doudianAddrSyncState, shopSigned.doudianAddressAlias], ["ZJ26891", "D2", "synced", "D2-ZJ26891-林二店"]);

  const syncGuardUid = asUserId("usr_pr08a_sync_guard");
  await putMany(dbInter, [
    [COLLECTIONS.USERS, mkWeaver(syncGuardUid, { phone: "13970000303", weaverNo: "ZJ26521", pool: "mp", doudianShopId: "D1", doudianAddrSyncState: "cold_evicted" })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr08a_sg", syncGuardUid, "weaver_send", { province: "浙江省", city: "杭州市", detail: "旧路1号" })],
  ]);
  const rePromoted = await upsertWeaverProfileService(dbInter, {
    userId: syncGuardUid, phone: "13970000303", realName: "林回归", weaverNo: "ZJ26521", pool: "live",
    sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "新路1号" },
  }, { now: baseTs + 200 });
  assert.deepEqual([rePromoted.user.pool, rePromoted.user.doudianAddrSyncState, buildDoudianAddressTodos([rePromoted.user]).length, buildDoudianAddressDeletionTodos([rePromoted.user]).length], ["live", "pending_sync", 1, 0]);
  const syncedAgain = await upsertWeaverProfileService(dbInter, {
    userId: syncGuardUid, phone: "13970000303", realName: "林回归", weaverNo: "ZJ26521", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
    sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "新路1号" },
  }, { now: baseTs + 210 });
  const switchedShop = await upsertWeaverProfileService(dbInter, {
    userId: syncGuardUid, phone: "13970000303", realName: "林跨店", weaverNo: "ZJ26521", pool: "live", doudianShopId: "D2",
    sendAddress: { province: "广东省", city: "深圳市", district: "南山区", detail: "深南路88号" },
  }, { now: baseTs + 220 });
  assert.deepEqual([syncedAgain.user.doudianAddrSyncState, switchedShop.user.doudianShopId, switchedShop.user.doudianAddrSyncState, isDoudianDispatchEligibleWeaver(switchedShop.user, "D2")], ["synced", "D2", "pending_sync", false]);
  const demoted = await upsertWeaverProfileService(dbInter, {
    userId: syncGuardUid, phone: "13970000303", realName: "林跨店", weaverNo: "ZJ26521", pool: "mp",
    sendAddress: { province: "广东省", city: "深圳市", district: "南山区", detail: "深南路88号" },
  }, { now: baseTs + 230 });
  assert.deepEqual([demoted.user.pool, demoted.user.doudianAddrSyncState, buildDoudianAddressDeletionTodos([demoted.user]).length], ["mp", "cold_evicted", 1]);

  const lockUid = asUserId("usr_pr08a_lock1");
  await putMany(dbInter, [
    [COLLECTIONS.USERS, mkWeaver(lockUid, { phone: "13970000304", weaverNo: "ZJ26522", realName: "锁一织女", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", defaultSendAddrId: undefined })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_random_lock1", lockUid, "weaver_send", { contactName: "锁一织女", contactPhone: "13970000304", province: "浙江省", city: "杭州市", detail: "原锁地址1号" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr08a_lock1", { channel: "douyin_online", assignedWeaverId: lockUid, status: "making" })],
  ]);
  await assert.rejects(
    () => upsertWeaverProfileService(dbInter, {
      userId: lockUid, phone: "13970000304", realName: "锁一织女", weaverNo: "ZJ26522", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "pending_sync",
      sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "原锁地址1号" },
    }, { now: baseTs + 300 }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  await assert.rejects(
    () => upsertWeaverProfileService(dbInter, {
      userId: lockUid, phone: "13970000304", realName: "锁一织女", weaverNo: "ZJ26522", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
      sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "新地址绕过" },
    }, { now: baseTs + 310 }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  const toctouUid = asUserId("usr_pr08a_toctou");
  await putMany(dbInter, [
    [COLLECTIONS.USERS, mkWeaver(toctouUid, { phone: "13970000305", weaverNo: "ZJ26523", realName: "竞态锁", pool: "mp", defaultSendAddrId: asAddressId("addr_toctou") })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_toctou", toctouUid, "weaver_send", { province: "浙江省", city: "杭州市", detail: "原路" })],
  ]);
  let promoted = false;
  const toctouDb = new Proxy(dbInter, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);
      if (typeof val !== "function") return val;
      if (prop === "transaction") {
        return async <T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> => {
          if (!promoted) {
            promoted = true;
            await promoteWeaverPoolService(dbInter, { userId: toctouUid, pool: "live", doudianShopId: "D1", markSynced: true, now: baseTs + 400 });
            await seedDoc(dbInter, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr08a_toctou", { channel: "douyin_online", assignedWeaverId: toctouUid, status: "making" }));
          }
          return target.transaction(fn);
        };
      }
      return val.bind(target);
    },
  });
  await assert.rejects(
    () => upsertWeaverProfileService(toctouDb, {
      userId: toctouUid, phone: "13970000305", realName: "并发覆写名", weaverNo: "ZJ26523", pool: "mp",
      sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "并发覆盖地址99号" },
    }, { now: baseTs + 410 }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === ERROR_CODES.CAS_CONFLICT,
  );
  assert.equal((await dbInter.get<UserDoc>(COLLECTIONS.USERS, toctouUid))?.pool, "live");
});

test("#98: catalogAdmin enforces Lock-1 on shop switch/sync downgrade, clears deletedAt on markSynced, blocks exiting/exited live pool, and serializes concurrent phone creates", async () => {
  const db = new InMemoryDb();
  const baseTs = T0 + 2_000_000;
  const wShop = asUserId("usr_i98_shop");
  const wMark = asUserId("usr_i98_mark");
  const wExit = asUserId("usr_i98_exit");
  const wExiting = asUserId("usr_i98_exiting");

  await putMany(db, [
    [COLLECTIONS.USERS, mkWeaver(wShop, { phone: "13980000101", weaverNo: "ZJ26951", realName: "切店锁一", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", defaultSendAddrId: asAddressId("addr_i98_shop") })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_i98_shop", wShop, "weaver_send", { province: "浙江省", city: "杭州市", detail: "锁一路1号" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_i98_inflight", { channel: "douyin_online", assignedWeaverId: wShop, status: "making" })],
    [COLLECTIONS.USERS, mkWeaver(wMark, { phone: "13980000102", weaverNo: "ZJ26952", realName: "重同步清除", pool: "mp", doudianShopId: "D1", doudianAddrSyncState: "cold_evicted", doudianAddressDeletedAt: baseTs - 10_000, defaultSendAddrId: asAddressId("addr_i98_mark") })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_i98_mark", wMark, "weaver_send", { province: "浙江省", city: "杭州市", detail: "重同步路2号" })],
    [COLLECTIONS.USERS, mkWeaver(wExit, { phone: "13980000103", weaverNo: "ZJ26953", realName: "已退出织女", pool: "mp", exitStatus: "exited", defaultSendAddrId: asAddressId("addr_i98_exit") })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_i98_exit", wExit, "weaver_send", { province: "浙江省", city: "杭州市", detail: "退出路3号" })],
    [COLLECTIONS.USERS, mkWeaver(wExiting, { phone: "13980000104", weaverNo: "ZJ26955", realName: "退出中织女", pool: "live", exitStatus: "exiting", doudianShopId: "D1", defaultSendAddrId: asAddressId("addr_i98_exiting") })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_i98_exiting", wExiting, "weaver_send", { province: "浙江省", city: "杭州市", detail: "退出中路4号" })],
  ]);

  // 1) promoteWeaverPoolService rejects shop switch while Douyin package is in-flight
  await assert.rejects(
    () => promoteWeaverPoolService(db, { userId: wShop, pool: "live", doudianShopId: "D2", now: baseTs + 10 }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  // 2) syncWeaverDoudianAddressService rejects shop switch and synced -> pending_sync downgrade while in-flight
  await assert.rejects(
    () => syncWeaverDoudianAddressService(db, { userId: wShop, state: "synced", doudianShopId: "D2", now: baseTs + 20 }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  await assert.rejects(
    () => syncWeaverDoudianAddressService(db, { userId: wShop, state: "pending_sync", now: baseTs + 30 }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  await assert.rejects(
    () => syncWeaverDoudianAddressService(db, { userId: wShop, state: "dirty_addr_changed", now: baseTs + 35 }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  // 3) promoteWeaverPoolService with markSynced: true clears stale doudianAddressDeletedAt
  const reSynced = await promoteWeaverPoolService(db, { userId: wMark, pool: "live", doudianShopId: "D1", markSynced: true, now: baseTs + 40 });
  assert.equal(reSynced.doudianAddrSyncState, "synced");
  assert.equal(reSynced.doudianAddressDeletedAt, undefined);

  // 4) upsertWeaverProfileService rejects pool: "live" on exited / exiting weavers (explicit & inherited)
  await assert.rejects(
    () => upsertWeaverProfileService(db, { userId: wExit, phone: "13980000103", realName: "已退出织女", weaverNo: "ZJ26953", pool: "live", sendAddress: { province: "浙江省", city: "杭州市", detail: "退出路3号" } }, { now: baseTs + 50 }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === ERROR_CODES.FORBIDDEN,
  );
  await assert.rejects(
    () => upsertWeaverProfileService(db, { userId: wExiting, phone: "13980000104", realName: "退出中织女", weaverNo: "ZJ26955", sendAddress: { province: "浙江省", city: "杭州市", detail: "退出中路4号" } }, { now: baseTs + 60 }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === ERROR_CODES.FORBIDDEN,
  );
  const demotedExiting = await upsertWeaverProfileService(db, { userId: wExiting, phone: "13980000104", realName: "退出中织女", weaverNo: "ZJ26955", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", detail: "退出中路4号" } }, { now: baseTs + 65 });
  assert.equal(demotedExiting.user.pool, "mp");

  // 5) Concurrent creates with distinct userIds and identical phone serialize inside tx
  const sharedPhone = "13980000999";
  const uA = asUserId("usr_i98_phone_a");
  const uB = asUserId("usr_i98_phone_b");
  const race = await Promise.allSettled([
    upsertWeaverProfileService(db, { userId: uA, phone: sharedPhone, realName: "并发甲", weaverNo: "ZJ26961", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", detail: "并发路1号" } }, { now: baseTs + 70 }),
    upsertWeaverProfileService(db, { userId: uB, phone: sharedPhone, realName: "并发乙", weaverNo: "ZJ26962", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", detail: "并发路2号" } }, { now: baseTs + 70 }),
  ]);
  const winners = race.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof upsertWeaverProfileService>>> => r.status === "fulfilled");
  const losers = race.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.equal(winners.length, 1, "exactly one concurrent create may claim the shared phone");
  assert.equal(losers.length, 1);
  assert.equal((losers[0]!.reason as { code?: string }).code, ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY);

  // Re-editing winner with a new phone releases the old lock so loser can claim it
  const winnerId = winners[0]!.value.user._id;
  const loserId = winnerId === uA ? uB : uA;
  const winnerNo = winnerId === uA ? "ZJ26961" : "ZJ26962";
  const loserNo = winnerId === uA ? "ZJ26962" : "ZJ26961";
  await upsertWeaverProfileService(db, { userId: winnerId, phone: "13980000888", realName: "已换号", weaverNo: winnerNo, pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", detail: "换号路1号" } }, { now: baseTs + 80 });
  const reclaimed = await upsertWeaverProfileService(db, { userId: loserId, phone: sharedPhone, realName: "继任者", weaverNo: loserNo, pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", detail: "换号路2号" } }, { now: baseTs + 90 });
  assert.equal(reclaimed.user.phone, sharedPhone);
});

test("#207: degraded sparse+unique inventory and app-layer concurrency-safe duplicate rejection", async () => {
  const sparseUniqueSpecs = Object.entries(CLOUD_INDEX_SPEC).flatMap(([col, defs]) =>
    defs.filter((d) => d.unique && d.sparse).map((d) => `${col}.${d.name}`),
  ).sort();
  assert.deepEqual(sparseUniqueSpecs, [
    "payments.uk_wxTransactionId",
    "users.uk_buyerOpenid",
    "users.uk_weaverNo",
    "users.uk_weaverOpenid",
    "weaverAccounts.uk_userId",
  ]);

  const db = new InMemoryDb();
  const { mtoProductId } = await seedCatalog(db, { now: T0, products: true });

  // 1) users.weaverNo: concurrent explicit duplicate with distinct userIds/phones rejects 1 loser,
  //    concurrent auto-allocation issues distinct codes, and patchUserFieldsAtomic blocks reassignment.
  const explicitRace = await Promise.allSettled([
    upsertWeaverProfileService(db, { userId: asUserId("usr_i207_wn_a"), phone: "13982070101", realName: "短码甲", weaverNo: "ZJ26971", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", detail: "短码路1号" } }, { now: T0 }),
    upsertWeaverProfileService(db, { userId: asUserId("usr_i207_wn_b"), phone: "13982070102", realName: "短码乙", weaverNo: "ZJ26971", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", detail: "短码路2号" } }, { now: T0 }),
  ]);
  const wnWinners = explicitRace.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof upsertWeaverProfileService>>> => r.status === "fulfilled");
  const wnLosers = explicitRace.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.equal(wnWinners.length, 1);
  assert.equal(wnLosers.length, 1);
  assert.equal((wnLosers[0]!.reason as { code?: string }).code, ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY);
  assert.equal((await db.find<UserDoc>(COLLECTIONS.USERS, (u) => u.weaverNo === "ZJ26971")).length, 1);
  await assert.rejects(
    () => patchUserFieldsAtomic(db, wnWinners[0]!.value.user._id, () => ({ weaverNo: "ZJ26979" }), { nowUtcMs: T0 + 10 }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  const autoCodes = await Promise.all(
    ["usr_i207_auto_1", "usr_i207_auto_2", "usr_i207_auto_3", "usr_i207_auto_4"].map((uid) =>
      withAllocatedWeaverShortCodeTx(db, { userId: asUserId(uid), provinceCode: "ZJ", nowUtcMs: T0 + 20 }, async (_tx, code) => code),
    ),
  );
  assert.equal(new Set(autoCodes).size, 4, `concurrent auto-allocation must issue 4 distinct weaverNo codes, got ${autoCodes.join(",")}`);

  // 2) weaverAccounts.userId: concurrent ledger postings converge on canonical _id=acc_<userId>,
  //    and non-canonical/duplicate accounts are rejected by worldInvariants and txInvariantCage.
  const targetUid = asUserId("usr_i207_acc");
  const accPostings = await Promise.all([1, 2, 3].map((i) =>
    postLedgerPair(db, {
      _id: asLedgerEntryId(`accrue:pkg_i207_${i}`),
      eventType: "pkg_accrue",
      bizId: `pkg_i207_${i}`,
      payeeId: targetUid,
      debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST,
      creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
      creditSubAccountId: targetUid,
      amountFen: asFen(2000),
      memo: `并发建户#${i}`,
      createdAt: T0 + 30 + i,
    }),
  ));
  assert.equal(accPostings.filter((r) => r.posted).length, 3);
  const accRows = await db.find<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, (a) => a.userId === targetUid);
  assert.deepEqual([accRows.length, accRows[0]?._id, accRows[0]?.payableBalanceFen], [1, weaverAccountId(targetUid), asFen(6000)]);
  await assert.rejects(
    () => db.put<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, {
      _id: asWeaverAccountId("acc_non_canonical_i207"),
      userId: targetUid,
      yarnPoolBalanceFen: ZERO_FEN,
      payableBalanceFen: ZERO_FEN,
      depositFen: ZERO_FEN,
      prepaidYarnBalanceFen: ZERO_FEN,
      version: 1,
      updatedAt: T0 + 40,
    }),
    /Law1: duplicate WeaverAccountDoc/,
  );
  const wxAdapter = new WxCloudDbAdapter(makeMockWxDb(new InMemoryDb()));
  await assert.rejects(
    () => wxAdapter.transaction((tx) => tx.insert<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, {
      _id: asWeaverAccountId("acc_non_canonical_wx_i207"),
      userId: targetUid,
      yarnPoolBalanceFen: ZERO_FEN,
      payableBalanceFen: ZERO_FEN,
      depositFen: ZERO_FEN,
      prepaidYarnBalanceFen: ZERO_FEN,
      version: 1,
      updatedAt: T0 + 40,
    })),
    /non-canonical weaver account id/,
  );

  // 3) Same-entity concurrency checks for users.buyerOpenid, users.weaverOpenid, and payments.wxTransactionId.
  //    CloudBase enforces non-sparse users.uk_phone (MgoIsUnique:true), so emulate that constraint for
  //    same-phone loginOrMergeUser recovery; cross-phone / cross-order guards are verified in the #228 test below.
  const claimedPhones = new Set<string>();
  const wrapInsert = (insertFn: DbAdapter["insert"], pendingPhones?: string[]): DbAdapter["insert"] => async (col, doc) => {
    let addedPhone: string | undefined;
    if (col === COLLECTIONS.USERS) {
      const phone = (doc as UserDoc).phone;
      if (phone && (claimedPhones.has(phone) || pendingPhones?.includes(phone))) return { inserted: false };
      if (phone) { if (pendingPhones) pendingPhones.push(phone); else claimedPhones.add(phone); addedPhone = phone; }
    }
    const res = await insertFn(col, doc);
    if (!res.inserted && addedPhone) {
      if (pendingPhones) { const idx = pendingPhones.indexOf(addedPhone); if (idx >= 0) pendingPhones.splice(idx, 1); }
      else claimedPhones.delete(addedPhone);
    }
    return res;
  };
  const phoneUniqueDb: DbAdapter = {
    get: db.get.bind(db), find: db.find.bind(db), findWhere: db.findWhere.bind(db),
    put: db.put.bind(db), atomicUpdate: db.atomicUpdate.bind(db), remove: db.remove.bind(db),
    insert: wrapInsert(db.insert.bind(db)),
    transaction: <T>(fn: (tx: TxDbAdapter) => Promise<T>) => db.transaction(async (realTx) => {
      const pendingPhones: string[] = [];
      const wrappedTx: TxDbAdapter = {
        isTransaction: true, get: realTx.get.bind(realTx), put: realTx.put.bind(realTx),
        atomicUpdate: realTx.atomicUpdate.bind(realTx), remove: realTx.remove.bind(realTx),
        transaction: async (inner) => inner(wrappedTx),
        insert: wrapInsert(realTx.insert.bind(realTx), pendingPhones),
      };
      const out = await fn(wrappedTx);
      for (const p of pendingPhones) claimedPhones.add(p);
      return out;
    }),
  };
  const bLogin = await Promise.all([
    loginOrMergeUser(phoneUniqueDb, { app: "mp-buyer", openid: "oid_i207_buyer", phone: "13982070201", nowUtcMs: T0 + 50 }),
    loginOrMergeUser(phoneUniqueDb, { app: "mp-buyer", openid: "oid_i207_buyer", phone: "13982070201", nowUtcMs: T0 + 50 }),
  ]);
  const wLogin = await Promise.all([
    loginOrMergeUser(phoneUniqueDb, { app: "mp-weaver", openid: "oid_i207_weaver", phone: "13982070202", nowUtcMs: T0 + 50 }),
    loginOrMergeUser(phoneUniqueDb, { app: "mp-weaver", openid: "oid_i207_weaver", phone: "13982070202", nowUtcMs: T0 + 50 }),
  ]);
  assert.equal((await db.find<UserDoc>(COLLECTIONS.USERS, (u) => u.buyerOpenid === "oid_i207_buyer")).length, 1);
  assert.equal(bLogin[0].user._id, bLogin[1].user._id);
  assert.equal((await db.find<UserDoc>(COLLECTIONS.USERS, (u) => u.weaverOpenid === "oid_i207_weaver")).length, 1);
  assert.equal(wLogin[0].user._id, wLogin[1].user._id);

  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wLogin[0].user._id, () => true, (u) => ({ ...u, pool: "mp", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300 }));
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_i207", bLogin[0].user._id, "buyer_recv"));
  const ord = (await createMpBuyerOrder(db, { buyerUserId: bLogin[0].user._id, productId: mtoProductId, receiverAddrId: "addr_i207", qty: 1, mchId: "MCH_PROD", nowUtcMs: T0 + 60 })).order;
  await Promise.all([
    handleWxPaySuccessWebhook(db, { orderId: ord._id, wxTransactionId: "WX_TX_I207_SAME", nowUtcMs: T0 + 70 }),
    handleWxPaySuccessWebhook(db, { orderId: ord._id, wxTransactionId: "WX_TX_I207_SAME", nowUtcMs: T0 + 70 }),
  ]);
  assert.equal((await db.find<PaymentDoc>(COLLECTIONS.PAYMENTS, (p) => p.wxTransactionId === "WX_TX_I207_SAME")).length, 1);
  assert.equal((await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e._id === ledgerKeyPay(ord._id))).length, 1);
});

test("#228 & #227: cross-entity unique reservations serialize openid/wxTransactionId/phone locks and register HARD_PREFIX_CATEGORY", async () => {
  const sha32 = (v: string) => crypto.createHash("sha256").update(v).digest("hex").slice(0, 32);
  const db = new InMemoryDb();
  const { mtoProductId } = await seedCatalog(db, { now: T0, products: true });

  // 1) #227 item 2 + #228: all 4 lock prefixes are hard-protected across config APIs
  for (const key of ["weaverPhone_testkey", "wxTx_testkey", "buyerOpenid_testkey", "weaverOpenid_testkey"] as const) {
    assert.deepEqual(classifyReservedConfigKey(key), { category: "system_internal", hardProtected: true });
    assert.equal(isHardProtectedConfigKey(key), true);
    await assert.rejects(() => upsertConfigDocAtomic(db, key, () => ({ _id: key, value: { spoof: 1 }, updatedAt: T0 })), (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => mergeSystemConfig(db, key, { spoof: 1 }, T0, undefined, "system_cron"), (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => upsertSystemConfig(db, key, { spoof: 1 }, "usr_admin_01", T0), (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => getSystemConfig(db, key), (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.FORBIDDEN);
  }

  // 2) Concurrent loginOrMergeUser with same openid and distinct phones yields strictly 1 winner
  for (const [app, openidField, oid, phoneA, phoneB] of [
    ["mp-buyer", "buyerOpenid", "oid_dup_buyer", "13911110001", "13911110002"],
    ["mp-weaver", "weaverOpenid", "oid_dup_weaver", "13922220001", "13922220002"],
  ] as const) {
    const race = await Promise.allSettled([
      loginOrMergeUser(db, { app, openid: oid, phone: phoneA, nowUtcMs: T0 + 100 }),
      loginOrMergeUser(db, { app, openid: oid, phone: phoneB, nowUtcMs: T0 + 100 }),
    ]);
    const ok = race.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof loginOrMergeUser>>> => r.status === "fulfilled");
    const err = race.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.deepEqual([ok.length, ok[0]?.value.created, err.length, (err[0]?.reason as { code?: string })?.code], [1, true, 1, ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY]);
    assert.equal((await db.find<UserDoc>(COLLECTIONS.USERS, (u) => u[openidField] === oid)).length, 1);
  }

  // 3) mergeExistingUserByPhone: concurrent bind rejects loser; allowOpenidRebind releases old lock & blocks stealing active lock
  await putMany(db, [
    [COLLECTIONS.USERS, mkWeaver("usr_228_m1", { phone: "13933330001", roles: ["buyer"], buyerOpenid: undefined })],
    [COLLECTIONS.USERS, mkWeaver("usr_228_m2", { phone: "13933330002", roles: ["buyer"], buyerOpenid: undefined })],
  ]);
  const mergeRace = await Promise.allSettled([
    loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_merge_shared", phone: "13933330001", nowUtcMs: T0 + 110 }),
    loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_merge_shared", phone: "13933330002", nowUtcMs: T0 + 110 }),
  ]);
  const mOk = mergeRace.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof loginOrMergeUser>>> => r.status === "fulfilled");
  const mErr = mergeRace.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.deepEqual([mOk.length, mErr.length, (mErr[0]?.reason as { code?: string })?.code], [1, 1, ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY]);
  const boundUserId = mOk[0]!.value.user._id;
  const boundPhone = mOk[0]!.value.user.phone;
  const otherPhone = boundPhone === "13933330001" ? "13933330002" : "13933330001";
  const otherUserId = boundUserId === "usr_228_m1" ? asUserId("usr_228_m2") : asUserId("usr_228_m1");
  await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_merge_other", phone: otherPhone, nowUtcMs: T0 + 120 });
  // Attempting to rebind boundUser onto otherUser's active openid must fail without dropping oid_merge_shared lock
  await assert.rejects(
    () => loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_merge_other", phone: boundPhone, allowOpenidRebind: true, nowUtcMs: T0 + 130 }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
  );
  assert.ok(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `buyerOpenid_${sha32("oid_merge_shared")}`));
  // Rotating boundUser to a fresh openid releases oid_merge_shared so otherUser can later claim it
  await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_merge_rotated", phone: boundPhone, allowOpenidRebind: true, nowUtcMs: T0 + 140 });
  assert.equal(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `buyerOpenid_${sha32("oid_merge_shared")}`), null);
  const reclaimed = await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_merge_shared", phone: otherPhone, allowOpenidRebind: true, nowUtcMs: T0 + 150 });
  assert.equal(reclaimed.user._id, otherUserId);

  // 4) Duplicate-phone tx insert failure rolls back losing openid lock (no orphan lock in CONFIG)
  const phoneTaken = "13944440001";
  let blockSecondInsert = true;
  const conflictInsertDb: DbAdapter = {
    get: db.get.bind(db), find: db.find.bind(db), findWhere: db.findWhere.bind(db),
    put: db.put.bind(db), atomicUpdate: db.atomicUpdate.bind(db), remove: db.remove.bind(db),
    insert: db.insert.bind(db),
    transaction: <T>(fn: (tx: TxDbAdapter) => Promise<T>) => db.transaction(async (realTx) => {
      const wrappedTx: TxDbAdapter = {
        isTransaction: true,
        get: realTx.get.bind(realTx), put: realTx.put.bind(realTx),
        atomicUpdate: realTx.atomicUpdate.bind(realTx), remove: realTx.remove.bind(realTx),
        transaction: async (inner) => inner(wrappedTx),
        insert: async (col, doc) => {
          if (col === COLLECTIONS.USERS && blockSecondInsert && (doc as UserDoc).phone === phoneTaken) {
            blockSecondInsert = false;
            return { inserted: false };
          }
          return realTx.insert(col, doc);
        },
      };
      return fn(wrappedTx);
    }),
  };
  await assert.rejects(
    () => loginOrMergeUser(conflictInsertDb, { app: "mp-buyer", openid: "oid_rollback_clean", phone: phoneTaken, nowUtcMs: T0 + 160 }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.CAS_CONFLICT,
  );
  assert.equal(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `buyerOpenid_${sha32("oid_rollback_clean")}`), null);

  // 5) Concurrent handleWxPaySuccessWebhook for two distinct orders with same wxTransactionId yields strictly 1 winner
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_228_pay_b", phone: "13955550001", nowUtcMs: T0 + 170 })).user;
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_228_pay_w", phone: "13955550002", nowUtcMs: T0 + 170 })).user;
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, weaver._id, () => true, (u) => ({ ...u, pool: "mp", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300 }));
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_228_pay", buyer._id, "buyer_recv"));
  const o1 = (await createMpBuyerOrder(db, { buyerUserId: buyer._id, productId: mtoProductId, receiverAddrId: "addr_228_pay", qty: 1, mchId: "MCH_PROD", nowUtcMs: T0 + 180 })).order;
  const o2 = (await createMpBuyerOrder(db, { buyerUserId: buyer._id, productId: mtoProductId, receiverAddrId: "addr_228_pay", qty: 1, mchId: "MCH_PROD", nowUtcMs: T0 + 180 })).order;
  const payRace = await Promise.allSettled([
    handleWxPaySuccessWebhook(db, { orderId: o1._id, wxTransactionId: "WX_TX_CROSS_ORDER_DUP", nowUtcMs: T0 + 190 }),
    handleWxPaySuccessWebhook(db, { orderId: o2._id, wxTransactionId: "WX_TX_CROSS_ORDER_DUP", nowUtcMs: T0 + 190 }),
  ]);
  const pOk = payRace.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof handleWxPaySuccessWebhook>>> => r.status === "fulfilled");
  const pErr = payRace.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.deepEqual([pOk.length, pOk[0]?.value.alreadyProcessed, pErr.length, (pErr[0]?.reason as { code?: string })?.code], [1, false, 1, ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY]);
  assert.equal((await db.find<PaymentDoc>(COLLECTIONS.PAYMENTS, (p) => p.wxTransactionId === "WX_TX_CROSS_ORDER_DUP")).length, 1);
  const [ord1After, ord2After] = await Promise.all([db.get<OrderDoc>(COLLECTIONS.ORDERS, o1._id), db.get<OrderDoc>(COLLECTIONS.ORDERS, o2._id)]);
  assert.deepEqual([ord1After?.status, ord2After?.status].sort(), ["paid", "unpaid"]);

  // 6) Legacy weaverPhone_ lock with only ownerUserId is honored and released on phone change
  const legacyPhone = "13966660001";
  const legacyKey = `weaverPhone_${sha32(legacyPhone)}`;
  const legUid = asUserId("usr_228_leg_w");
  await putMany(db, [
    [COLLECTIONS.CONFIG, { _id: legacyKey, ownerUserId: legUid, value: { ownerUserId: legUid }, updatedAt: T0 }],
    [COLLECTIONS.USERS, mkWeaver(legUid, { phone: legacyPhone, weaverNo: "ZJ26881", pool: "mp" })],
  ]);
  await assert.rejects(
    () => upsertWeaverProfileService(db, { userId: asUserId("usr_228_other_w"), phone: legacyPhone, realName: "冒领", weaverNo: "ZJ26882", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", detail: "测试路1号" } }, { now: T0 + 200 }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
  );
  await upsertWeaverProfileService(db, { userId: legUid, phone: "13966660002", realName: "已换号", weaverNo: "ZJ26881", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", detail: "测试路2号" } }, { now: T0 + 210 });
  assert.equal(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, legacyKey), null);

  // 7) Orphan wxTx_ lock is NOT leaked when PaymentDoc is already paid/refunded or absent
  const oPaidPay = (await createMpBuyerOrder(db, { buyerUserId: buyer._id, productId: mtoProductId, receiverAddrId: "addr_228_pay", qty: 1, mchId: "MCH_PROD", nowUtcMs: T0 + 220 })).order;
  await patchDoc(db, COLLECTIONS.PAYMENTS, paymentId(oPaidPay._id), (p) => ({ ...p, status: "paid" as const, wxTransactionId: "WX_REAL_KEEP", paidAt: T0 + 220 }));
  await handleWxPaySuccessWebhook(db, { orderId: oPaidPay._id, wxTransactionId: "WX_NO_LEAK_PAID", nowUtcMs: T0 + 225 });
  assert.equal(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `wxTx_${sha32("WX_NO_LEAK_PAID")}`), null);

  const oMissingPay = mkOrder("ord_228_nopay", { buyerUserId: buyer._id, status: "unpaid", skuCode: "TZ-SASA-01" });
  await db.insert(COLLECTIONS.ORDERS, oMissingPay);
  await handleWxPaySuccessWebhook(db, { orderId: oMissingPay._id, wxTransactionId: "WX_NO_LEAK_ABSENT", nowUtcMs: T0 + 227 });
  assert.equal(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `wxTx_${sha32("WX_NO_LEAK_ABSENT")}`), null);

  // 8) Delayed real webhook upgrades synthetic wx_heal_<ordId> payment & swaps wxTx_ lock atomically
  const oHeal = (await createMpBuyerOrder(db, { buyerUserId: buyer._id, productId: mtoProductId, receiverAddrId: "addr_228_pay", qty: 1, mchId: "MCH_PROD", nowUtcMs: T0 + 230 })).order;
  await sweepExpiredUnpaidOrders(db, T0 + 230 + 30 * MINUTE_MS, { paymentPort: { queryOrder: async () => ({ tradeState: "SUCCESS" as const }) } });
  const oSteal = (await createMpBuyerOrder(db, { buyerUserId: buyer._id, productId: mtoProductId, receiverAddrId: "addr_228_pay", qty: 1, mchId: "MCH_PROD", nowUtcMs: T0 + 230 + 31 * MINUTE_MS })).order;
  const healPayKey = `wx_heal_${oHeal._id}`;
  assert.equal((await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(oHeal._id)))?.wxTransactionId, healPayKey);
  const realAfterHeal = await handleWxPaySuccessWebhook(db, { orderId: oHeal._id, wxTransactionId: "42000099990001", nowUtcMs: T0 + 230 + 31 * MINUTE_MS });
  assert.equal(realAfterHeal.alreadyProcessed, true);
  assert.equal((await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(oHeal._id)))?.wxTransactionId, "42000099990001");
  assert.equal(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `wxTx_${sha32(healPayKey)}`), null);
  await assert.rejects(
    () => handleWxPaySuccessWebhook(db, { orderId: oSteal._id, wxTransactionId: "42000099990001", nowUtcMs: T0 + 230 + 32 * MINUTE_MS }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
  );
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, oSteal._id))?.status, "unpaid");

  // 9) isInsertConflict rejects mismatched phone when racing caller bound openid to another phone
  let injectedRace = true;
  const raceInsertDb: DbAdapter = {
    get: db.get.bind(db), find: db.find.bind(db), findWhere: db.findWhere.bind(db),
    put: db.put.bind(db), atomicUpdate: db.atomicUpdate.bind(db), remove: db.remove.bind(db),
    insert: db.insert.bind(db),
    transaction: <T>(fn: (tx: TxDbAdapter) => Promise<T>) => db.transaction(async (realTx) => {
      const wrappedTx: TxDbAdapter = {
        isTransaction: true, get: realTx.get.bind(realTx), put: realTx.put.bind(realTx),
        atomicUpdate: realTx.atomicUpdate.bind(realTx), remove: realTx.remove.bind(realTx),
        transaction: async (inner) => inner(wrappedTx),
        insert: async (col, doc) => {
          if (col === COLLECTIONS.USERS && injectedRace && (doc as UserDoc).phone === "13977770002") {
            injectedRace = false;
            await db.insert(COLLECTIONS.USERS, mkWeaver("usr_228_racer", { phone: "13977770001", roles: ["buyer"], buyerOpenid: "oid_insert_race_mismatch" }));
            return { inserted: false };
          }
          return realTx.insert(col, doc);
        },
      };
      return fn(wrappedTx);
    }),
  };
  await assert.rejects(
    () => loginOrMergeUser(raceInsertDb, { app: "mp-buyer", openid: "oid_insert_race_mismatch", phone: "13977770002", nowUtcMs: T0 + 240 }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
  );

  // 10) Openid trimming matches legacy user, blocks padded hijack, and trims on signup/rebind
  await db.insert(COLLECTIONS.USERS, mkWeaver("usr_228_pad_leg", { phone: "13988880001", roles: ["buyer"], buyerOpenid: "oid_pad_leg" }));
  await assert.rejects(
    () => loginOrMergeUser(db, { app: "mp-buyer", openid: " oid_pad_leg ", phone: "13988880002", nowUtcMs: T0 + 250 }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
  );
  const padSignup = await loginOrMergeUser(db, { app: "mp-buyer", openid: " oid_pad_new ", phone: "13988880003", nowUtcMs: T0 + 251 });
  assert.equal(padSignup.user.buyerOpenid, "oid_pad_new");
  assert.equal((await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_pad_new", nowUtcMs: T0 + 252 })).user._id, padSignup.user._id);

  // 11) Legacy whitespace/unnormalized phone & openid release safely without VALIDATION_ERROR or orphan lock
  const wsUid = asUserId("usr_228_ws_phone");
  await db.insert(COLLECTIONS.USERS, mkWeaver(wsUid, { phone: "   ", weaverNo: "ZJ26883", pool: "mp" }));
  await upsertWeaverProfileService(db, { userId: wsUid, phone: "13988880011", realName: "补号", weaverNo: "ZJ26883", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", detail: "测试路3号" } }, { now: T0 + 260 });
  const unnormUid = asUserId("usr_228_unnorm_phone");
  const normOldKey = `weaverPhone_${sha32("13988880012")}`;
  await putMany(db, [
    [COLLECTIONS.CONFIG, { _id: normOldKey, ownerUserId: unnormUid, value: { ownerUserId: unnormUid }, updatedAt: T0 }],
    [COLLECTIONS.USERS, mkWeaver(unnormUid, { phone: "+86 139-8888-0012", weaverNo: "ZJ26885", pool: "mp" })],
  ]);
  await upsertWeaverProfileService(db, { userId: unnormUid, phone: "13988880013", realName: "归一化换号", weaverNo: "ZJ26885", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", detail: "测试路4号" } }, { now: T0 + 265 });
  assert.equal(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, normOldKey), null);
  await db.insert(COLLECTIONS.USERS, mkWeaver("usr_228_ws_oid", { phone: "13988880014", roles: ["buyer"], buyerOpenid: "   ", unionid: "u_ws_oid" }));
  const wsOidRes = await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_ws_clean", phone: "13988880014", unionid: "u_ws_oid", nowUtcMs: T0 + 270 });
  assert.equal(wsOidRes.user.buyerOpenid, "oid_ws_clean");

  // 12) reserveUniqueKeyTx re-reads lock owner on insert conflict so same-owner races succeed idempotently
  await db.insert(COLLECTIONS.CONFIG, { _id: `wxTx_${sha32("WX_SAME_OWNER")}`, ownerId: "ord_same", value: { ownerId: "ord_same" }, updatedAt: T0 });
  const sameOwnerKey = await db.transaction(async (realTx) => {
    let readOnce = false;
    const staleTx: TxDbAdapter = {
      isTransaction: true,
      get: async (col, id) => {
        if (id === `wxTx_${sha32("WX_SAME_OWNER")}` && !readOnce) { readOnce = true; return null; }
        return realTx.get(col, id);
      },
      insert: realTx.insert.bind(realTx), put: realTx.put.bind(realTx), atomicUpdate: realTx.atomicUpdate.bind(realTx), remove: realTx.remove.bind(realTx),
      transaction: async (inner) => inner(staleTx),
    };
    return reserveUniqueKeyTx(staleTx, "wxTx_", "WX_SAME_OWNER", "ord_same", { nowUtcMs: T0 + 280 });
  });
  assert.equal(sameOwnerKey, `wxTx_${sha32("WX_SAME_OWNER")}`);
});

test("BP14-D9 (D3B-04 Part B): requestMpBuyerRefund locks RefundDoc and freezes package BEFORE cancelPickup, compensates failures via DLQ + retry sweep, and guards post-tx races", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_bp14_d9", phone: "13990001409", nowUtcMs: T0 })).user;
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_bp14_d9", phone: "13990001419", nowUtcMs: T0 })).user;
  const seedReadyPkg = async (tag: string, taskId: string, trackingNo: string) => {
    const ord = mkOrder(`ord_d9_${tag}`, { buyerUserId: buyer._id, status: "paid", totalPaidFen: asFen(5800) });
    const pkg = mkPkg(`pkg_d9_${tag}`, { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyer._id, assignedWeaverId: weaver._id, orderIds: [ord._id], status: "ready_to_ship" });
    const ship = mkShipment(pkg._id, { fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: taskId, trackingNo: asTrackingNo(trackingNo), pickupRetryCount: 0, status: "pickup_scheduled" });
    await putMany(db, [[COLLECTIONS.ORDERS, ord], [COLLECTIONS.ORDER_PACKAGES, pkg], [COLLECTIONS.SHIPMENTS, ship]]);
    return { ord, pkg, ship };
  };

  // 1) W12 witness: simulated tx abort MUST NOT cancel Kuaidi100 pickup or mutate ShipmentDoc
  const s1 = await seedReadyPkg("abort", "kd_d9_abort", "YT1409001");
  let cancelAbortCalls = 0;
  const abortTxDb: DbAdapter = {
    get: db.get.bind(db), find: db.find.bind(db), findWhere: db.findWhere.bind(db),
    insert: db.insert.bind(db), put: db.put.bind(db), atomicUpdate: db.atomicUpdate.bind(db), remove: db.remove.bind(db),
    transaction: async () => { throw new Error("TX_ABORT_SIMULATED"); },
  };
  await assert.rejects(
    () => requestMpBuyerRefund(abortTxDb, {
      orderId: s1.ord._id, buyerUserId: buyer._id, reason: "事务中止测试",
      logisticsPort: { cancelPickup: async () => { cancelAbortCalls++; } }, nowUtcMs: T0 + 100,
    }),
    /TX_ABORT_SIMULATED/,
  );
  assert.equal(cancelAbortCalls, 0);
  const ship1After = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s1.ship._id);
  const pkg1After = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, s1.pkg._id);
  assert.deepEqual([ship1After?.status, ship1After?.kuaidi100TaskId, pkg1After?.aftersaleState, (await db.find<RefundDoc>(COLLECTIONS.REFUNDS, (r) => r.orderId === s1.ord._id)).length], ["pickup_scheduled", "kd_d9_abort", undefined, 0]);

  // 2) Lock-first ordering: inside cancelPickup callback, RefundDoc(pending_review) and package freeze are already committed
  const s2 = await seedReadyPkg("order", "kd_d9_order", "YT1409002");
  let sawRefStatus: string | undefined, sawAftersaleState: string | undefined;
  const ref2 = await requestMpBuyerRefund(db, {
    orderId: s2.ord._id, buyerUserId: buyer._id, reason: "先锁后撤顺序验证",
    logisticsPort: {
      cancelPickup: async () => {
        const refs = await db.find<RefundDoc>(COLLECTIONS.REFUNDS, (r) => r.orderId === s2.ord._id);
        sawRefStatus = refs[0]?.status;
        sawAftersaleState = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, s2.pkg._id))?.aftersaleState;
      },
    },
    nowUtcMs: T0 + 200,
  });
  assert.deepEqual([ref2.status, sawRefStatus, sawAftersaleState, (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s2.ship._id))?.status], ["pending_review", "pending_review", "pending_review", "ready_to_ship"]);

  // 3) External cancelPickup failure keeps RefundDoc(pending_review) + freeze, records DLQ & alerts, and 5-min watchdog retries + settles DLQ
  const s3 = await seedReadyPkg("fail", "kd_d9_fail", "YT1409003");
  let failAttempts = 0;
  const ref3 = await requestMpBuyerRefund(db, {
    orderId: s3.ord._id, buyerUserId: buyer._id, reason: "撤件失败走巡检",
    logisticsPort: { cancelPickup: async () => { failAttempts++; throw new Error("KD100_TIMEOUT"); } },
    nowUtcMs: T0 + 300,
  });
  assert.deepEqual([failAttempts, ref3.status], [3, "pending_review"]);
  const ship3Mid = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s3.ship._id);
  const pkg3Mid = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, s3.pkg._id);
  const dlq3Id = asNotificationId(`dlq_kuaidi100_cancel_refund_pickup_${ref3._id}`);
  assert.deepEqual([ship3Mid?.status, ship3Mid?.kuaidi100TaskId, ship3Mid?.pickupRetryCount, pkg3Mid?.aftersaleState], ["pickup_scheduled", "kd_d9_fail", 0, "pending_review"]);
  assert.equal((await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, dlq3Id))?.status, "queued");
  assert.ok(await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_kd100_refund_cancel_${ref3._id}`)));
  assert.ok(await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(`alert_kd100_refund_cancel_${ref3._id}`)));
  assert.ok(await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_mp_refund_req_${ref3._id}`)));

  const retryCancelled: string[] = [];
  const retryPorts = createMockExternalPorts();
  await reconcileStuckRefundingDocs(db, retryPorts.payment, T0 + 300 + 10 * MINUTE_MS, {
    logisticsPort: {
      ...retryPorts.logistics,
      cancelPickup: async (taskId: string) => { retryCancelled.push(taskId); },
    },
  });
  assert.deepEqual(retryCancelled, ["kd_d9_fail"]);
  const ship3After = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s3.ship._id);
  assert.deepEqual([ship3After?.status, ship3After?.kuaidi100TaskId, ship3After?.pickupRetryCount, ship3After?.voidedTrackingNos?.includes("YT1409003")], ["ready_to_ship", undefined, 1, true]);
  assert.equal((await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, dlq3Id))?.status, "sent");
  await reconcileStuckRefundingDocs(db, retryPorts.payment, T0 + 300 + 20 * MINUTE_MS, {
    logisticsPort: { ...retryPorts.logistics, cancelPickup: async (taskId: string) => { retryCancelled.push(taskId); } },
  });
  assert.deepEqual(retryCancelled, ["kd_d9_fail"]);

  // 4) Concurrent admin reject between tx commit and post-tx cancelPickup MUST NOT cancel live pickup
  const s4 = await seedReadyPkg("rej", "kd_d9_rej", "YT1409004");
  let injectedRej = false, rejCancelCalls = 0;
  const rejRaceDb: DbAdapter = new Proxy(db, {
    get(target, prop, recv) {
      if (prop === "transaction") {
        return async <T>(fn: Parameters<DbAdapter["transaction"]>[0]) => {
          const out = await target.transaction<T>(fn as Parameters<typeof target.transaction<T>>[0]);
          if (!injectedRej) {
            injectedRej = true;
            const committedRef = (await target.find<RefundDoc>(COLLECTIONS.REFUNDS, (r) => r.orderId === s4.ord._id))[0]!;
            await resolvePendingRefundByAdmin(target, { refundId: committedRef._id, adminUserId: "usr_admin", approve: false, nowUtcMs: T0 + 410 });
          }
          return out;
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as DbAdapter;
  await requestMpBuyerRefund(rejRaceDb, {
    orderId: s4.ord._id, buyerUserId: buyer._id, reason: "驳回竞态",
    logisticsPort: { cancelPickup: async () => { rejCancelCalls++; } }, nowUtcMs: T0 + 400,
  });
  assert.deepEqual([injectedRej, rejCancelCalls, (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s4.ship._id))?.status, (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, s4.pkg._id))?.aftersaleState], [true, 0, "pickup_scheduled", undefined]);

  // 5) Concurrent courier pickup between tx commit and post-tx cancelPickup skips cancelPickup with zero cancel-failed DLQ
  const s5 = await seedReadyPkg("pick", "kd_d9_pick", "YT1409005");
  let injectedPick = false, pickCancelCalls = 0;
  const pickRaceDb: DbAdapter = new Proxy(db, {
    get(target, prop, recv) {
      if (prop === "transaction") {
        return async <T>(fn: Parameters<DbAdapter["transaction"]>[0]) => {
          const out = await target.transaction<T>(fn as Parameters<typeof target.transaction<T>>[0]);
          if (!injectedPick) {
            injectedPick = true;
            await handleKuaidi100Webhook(target, { packageId: s5.pkg._id, taskId: "kd_d9_pick", state: "picked_up", trackingNo: "YT1409005", nowUtcMs: T0 + 510 });
          }
          return out;
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as DbAdapter;
  const ref5 = await requestMpBuyerRefund(pickRaceDb, {
    orderId: s5.ord._id, buyerUserId: buyer._id, reason: "已揽收竞态",
    logisticsPort: { cancelPickup: async () => { pickCancelCalls++; } }, nowUtcMs: T0 + 500,
  });
  assert.deepEqual([injectedPick, pickCancelCalls, (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, s5.pkg._id))?.aftersaleState], [true, 0, "in_transit_intercept"]);
  assert.equal(await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(`dlq_kuaidi100_cancel_refund_pickup_${ref5._id}`)), null);

  // 6) Concurrent duplicate requestMpBuyerRefund calls invoke cancelPickup strictly once
  const s6 = await seedReadyPkg("dup", "kd_d9_dup", "YT1409006");
  let dupCancelCalls = 0;
  const dupRes = await Promise.allSettled([
    requestMpBuyerRefund(db, { orderId: s6.ord._id, buyerUserId: buyer._id, reason: "并发1", logisticsPort: { cancelPickup: async () => { dupCancelCalls++; } }, nowUtcMs: T0 + 600 }),
    requestMpBuyerRefund(db, { orderId: s6.ord._id, buyerUserId: buyer._id, reason: "并发2", logisticsPort: { cancelPickup: async () => { dupCancelCalls++; } }, nowUtcMs: T0 + 600 }),
  ]);
  assert.equal(dupRes.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(dupRes.filter((r) => r.status === "rejected" && (r.reason as { code?: string })?.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY).length, 1);
  assert.equal(dupCancelCalls, 1);
});

test("BP14-D9 /interrogate regressions: TOCTOU guards, DLQ hygiene, anti-starvation, deadline isolation, round-robin, and gateway classification", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_d9_int", phone: "13990001429", nowUtcMs: T0 })).user;
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_d9_int", phone: "13990001439", nowUtcMs: T0 })).user;
  const seed = async (tag: string, taskId: string, opts?: { ordId?: string; shipStatus?: ShipmentDoc["status"]; pkgAftersale?: OrderPackageDoc["aftersaleState"]; refCreatedAt?: number; pkgUpdatedAt?: number }) => {
    const oid = opts?.ordId ?? `ord_d9i_${tag}`;
    const ord = mkOrder(oid, { buyerUserId: buyer._id, status: "paid", totalPaidFen: asFen(5800) });
    const pkg = mkPkg(`pkg_d9i_${tag}`, { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyer._id, assignedWeaverId: weaver._id, orderIds: [ord._id], status: "ready_to_ship", ...(opts?.pkgAftersale ? { aftersaleState: opts.pkgAftersale } : {}), ...(opts?.pkgUpdatedAt ? { updatedAt: opts.pkgUpdatedAt } : {}) });
    const ship = mkShipment(pkg._id, { fulfillMode: "kuaidi100_pickup", ...(taskId ? { kuaidi100TaskId: taskId } : {}), trackingNo: asTrackingNo(`YT${tag.slice(0, 6).replace(/[^a-zA-Z0-9]/g, "0")}999`), pickupRetryCount: 0, status: opts?.shipStatus ?? "pickup_scheduled" });
    await putMany(db, [[COLLECTIONS.ORDERS, ord], [COLLECTIONS.ORDER_PACKAGES, pkg], [COLLECTIONS.SHIPMENTS, ship]]);
    return { ord, pkg, ship };
  };
  const ports = createMockExternalPorts();

  // 1) Admin reject during retry backoff stops further cancelPickup attempts and settles DLQ honestly
  const rejBo = await seed("rejbo", "kd_rejbo");
  let rejBoAttempts = 0;
  const rejBoRef = await requestMpBuyerRefund(db, {
    orderId: rejBo.ord._id, buyerUserId: buyer._id, reason: "驳回退避竞态", nowUtcMs: T0 + 10,
    logisticsPort: {
      cancelPickup: async () => {
        rejBoAttempts++;
        const committed = (await db.find<RefundDoc>(COLLECTIONS.REFUNDS, (r) => r.orderId === rejBo.ord._id))[0]!;
        await resolvePendingRefundByAdmin(db, { refundId: committed._id, adminUserId: "usr_admin", approve: false, nowUtcMs: T0 + 15 });
        throw new Error("TRANSIENT_503");
      },
    },
  });
  assert.deepEqual([rejBoAttempts, (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, rejBo.pkg._id))?.aftersaleState, (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, rejBo.ship._id))?.status], [1, undefined, "pickup_scheduled"]);
  assert.equal(await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(`dlq_kuaidi100_cancel_refund_pickup_${rejBoRef._id}`)), null);

  // 2) Admin approve settles pre-existing cancel_refund_pickup DLQ; picked_up during backoff stops retries with zero DLQ
  const appSeq = await seed("appseq", "kd_appseq");
  const appRef = await requestMpBuyerRefund(db, {
    orderId: appSeq.ord._id, buyerUserId: buyer._id, reason: "通过关死信", nowUtcMs: T0 + 20,
    logisticsPort: { cancelPickup: async () => { throw new Error("TIMEOUT_1"); } },
  });
  const appDlqId = asNotificationId(`dlq_kuaidi100_cancel_refund_pickup_${appRef._id}`);
  assert.equal((await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, appDlqId))?.status, "queued");
  await resolvePendingRefundByAdmin(db, { refundId: appRef._id, adminUserId: "usr_admin", approve: true, paymentPort: ports.payment, logisticsPort: ports.logistics, nowUtcMs: T0 + 30 });
  assert.equal((await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, appDlqId))?.status, "sent");

  const pkBo = await seed("pkbo", "kd_pkbo");
  let pkBoAttempts = 0;
  const pkBoRef = await requestMpBuyerRefund(db, {
    orderId: pkBo.ord._id, buyerUserId: buyer._id, reason: "揽收退避竞态", nowUtcMs: T0 + 40,
    logisticsPort: {
      cancelPickup: async () => {
        pkBoAttempts++;
        await handleKuaidi100Webhook(db, { packageId: pkBo.pkg._id, taskId: "kd_pkbo", state: "picked_up", trackingNo: pkBo.ship.trackingNo, nowUtcMs: T0 + 45 });
        throw new Error("CANNOT_CANCEL_PICKED_UP");
      },
    },
  });
  assert.deepEqual([pkBoAttempts, (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkBo.pkg._id))?.status], [1, "shipped"]);
  assert.equal(await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(`dlq_kuaidi100_cancel_refund_pickup_${pkBoRef._id}`)), null);

  // 3) 4xx fails fast in 1 attempt; concurrent taskId swap points DLQ at live new task
  const err400 = await seed("e400", "kd_e400");
  let attempts400 = 0;
  await requestMpBuyerRefund(db, {
    orderId: err400.ord._id, buyerUserId: buyer._id, reason: "400快败", nowUtcMs: T0 + 50,
    logisticsPort: { cancelPickup: async () => { attempts400++; throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "已揽收无法取消", { provider: "kuaidi100", returnCode: "400" }); } },
  });
  assert.equal(attempts400, 1);

  const swap = await seed("swap", "kd_swap_old");
  const swapRef = await requestMpBuyerRefund(db, {
    orderId: swap.ord._id, buyerUserId: buyer._id, reason: "任务切换", nowUtcMs: T0 + 60,
    logisticsPort: { cancelPickup: async () => { await patchDoc<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, swap.ship._id, { kuaidi100TaskId: "kd_swap_new" }); } },
  });
  const swapDlq = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(`dlq_kuaidi100_cancel_refund_pickup_${swapRef._id}`));
  assert.equal(swapDlq?.payload?.targetId, "kd_swap_new");

  // 4) 220-char OrderId bounded safely; ord:a vs ord.a produce distinct DLQ IDs without cross-closing
  const longOrdId = `ord_long_${"x".repeat(211)}`;
  const longS = await seed("long", "kd_long", { ordId: longOrdId });
  const longRef = await requestMpBuyerRefund(db, {
    orderId: longS.ord._id, buyerUserId: buyer._id, reason: "长单号", nowUtcMs: T0 + 70,
    logisticsPort: { cancelPickup: async () => { throw new Error("TIMEOUT_LONG"); } },
  });
  assert.equal(longRef.status, "pending_review");
  assert.ok(await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_mp_refund_req_${longRef._id}`)));

  const colA = await seed("cola", "kd_col_a", { ordId: "ord:d9a" });
  const colB = await seed("colb", "kd_col_b", { ordId: "ord.d9a" });
  await requestMpBuyerRefund(db, { orderId: colA.ord._id, buyerUserId: buyer._id, reason: "冒号", nowUtcMs: T0 + 80, logisticsPort: { cancelPickup: async () => { throw new Error("ERR_A"); } } });
  await requestMpBuyerRefund(db, { orderId: colB.ord._id, buyerUserId: buyer._id, reason: "点号", nowUtcMs: T0 + 80, logisticsPort: { cancelPickup: async () => { throw new Error("ERR_B"); } } });
  const colDlqs = await listOpenDeadLetters(db, 50);
  const colIds = new Set(colDlqs.filter((d) => d.operation === "cancel_refund_pickup" && (d.targetId === "kd_col_a" || d.targetId === "kd_col_b")).map((d) => d.id));
  assert.equal(colIds.size, 2);

  // 5) Retry sweep: 50 non-pickup pending_review pkgs, missing aftersaleRequestedAt, non-empty excludeIds, sub-budget deadline, DB error isolation, circuit_open break, orphan DLQ settle & round-robin
  const swDb = new InMemoryDb();
  await seedCatalog(swDb, { now: T0 });
  for (let i = 0; i < 50; i++) {
    const o = mkOrder(`ord_np_${i}`, { buyerUserId: buyer._id, status: "paid", totalPaidFen: asFen(5800) });
    const p = mkPkg(`pkg_np_${String(i).padStart(2, "0")}`, { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyer._id, assignedWeaverId: weaver._id, orderIds: [o._id], status: "ready_to_ship", aftersaleState: "pending_review" });
    await putMany(swDb, [[COLLECTIONS.ORDERS, o], [COLLECTIONS.ORDER_PACKAGES, p]]);
  }
  const s51Ord = mkOrder("ord_s51", { buyerUserId: buyer._id, status: "paid", totalPaidFen: asFen(5800) });
  const s51Pkg = mkPkg("pkg_s51", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyer._id, assignedWeaverId: weaver._id, orderIds: [s51Ord._id], status: "ready_to_ship", aftersaleState: "pending_review", updatedAt: T0 + 9 * MINUTE_MS });
  const s51Ship = mkShipment(s51Pkg._id, { fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: "kd_s51", trackingNo: asTrackingNo("YT5100001"), status: "pickup_scheduled" });
  const s51Ref = mkRefund("ref_s51", s51Ord._id, s51Pkg._id, { channel: "mp_wechat", trigger: "buyer_in_making", status: "pending_review", createdAt: T0 });
  const stuckOrd = mkOrder("ord_sw_stuck", { buyerUserId: buyer._id, status: "paid", totalPaidFen: asFen(5800) });
  const stuckPkg = mkPkg("pkg_sw_stuck", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyer._id, assignedWeaverId: weaver._id, orderIds: [stuckOrd._id], status: "cancelled_made" });
  const stuckRef = mkRefund("ref_sw_stuck", stuckOrd._id, stuckPkg._id, { channel: "mp_wechat", trigger: "buyer_in_making", status: "refunding", createdAt: T0 });
  const orphOrd = mkOrder("ord_orph", { buyerUserId: buyer._id, status: "paid", totalPaidFen: asFen(5800) });
  const orphPkg = mkPkg("pkg_orph", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyer._id, assignedWeaverId: weaver._id, orderIds: [orphOrd._id], status: "ready_to_ship", aftersaleState: "pending_review" });
  const orphShip = mkShipment(orphPkg._id, { fulfillMode: "kuaidi100_pickup", status: "ready_to_ship" });
  const orphRef = mkRefund("ref_orph_1", orphOrd._id, orphPkg._id, { channel: "mp_wechat", trigger: "buyer_in_making", status: "pending_review", createdAt: T0 });
  const orphDlqId = asNotificationId("dlq_kuaidi100_cancel_refund_pickup_ref_orph_1");
  await putMany(swDb, [
    [COLLECTIONS.ORDERS, s51Ord], [COLLECTIONS.ORDER_PACKAGES, s51Pkg], [COLLECTIONS.SHIPMENTS, s51Ship], [COLLECTIONS.REFUNDS, s51Ref],
    [COLLECTIONS.ORDERS, stuckOrd], [COLLECTIONS.ORDER_PACKAGES, stuckPkg], [COLLECTIONS.REFUNDS, stuckRef],
    [COLLECTIONS.ORDERS, orphOrd], [COLLECTIONS.ORDER_PACKAGES, orphPkg], [COLLECTIONS.SHIPMENTS, orphShip], [COLLECTIONS.REFUNDS, orphRef],
    [COLLECTIONS.NOTIFICATIONS, { _id: orphDlqId, userId: "usr_admin", channel: "system_alert", scene: "dlq_external_call", status: "queued", payload: { service: "kuaidi100", operation: "cancel_refund_pickup", targetId: "kd_orph", retryCount: 1, meta: { packageId: orphPkg._id, refundId: orphRef._id } }, createdAt: T0, updatedAt: T0 }],
  ]);

  const seen51: string[] = [];
  const resWithErr = await reconcileStuckRefundingDocs(
    new Proxy(swDb, {
      get(target, prop, recv) {
        if (prop === "findWhere") {
          return async (...args: Parameters<DbAdapter["findWhere"]>) => {
            if (args[0] === COLLECTIONS.SHIPMENTS) throw new Error("TRANSIENT_SHIP_ERR");
            return target.findWhere(...args);
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as DbAdapter,
    { initiateRefund: async () => ({ wxRefundId: "WXR", status: "SUCCESS" as const }), queryRefund: async () => ({ wxRefundId: "WXR", status: "SUCCESS" as const }) },
    T0 + 10 * MINUTE_MS,
    { logisticsPort: { ...ports.logistics, cancelPickup: async (t: string) => { seen51.push(t); } }, excludeIds: new Set(["unrelated_id"]) },
  );
  assert.deepEqual([resWithErr.checked, resWithErr.completed, seen51], [1, 1, []]);

  await reconcileStuckRefundingDocs(swDb, ports.payment, T0 + 10 * MINUTE_MS, {
    logisticsPort: { ...ports.logistics, cancelPickup: async (t: string) => { seen51.push(t); } },
    excludeIds: new Set(["unrelated_id"]),
  });
  assert.deepEqual(seen51, ["kd_s51"]);
  assert.equal((await swDb.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, orphDlqId))?.status, "sent");

  // 6) circuit_open breaks batch immediately; round-robin rotates failing front item behind never-tried items; isolated settle failure never corrupts DLQ
  const rrDb = new InMemoryDb();
  await seedCatalog(rrDb, { now: T0 });
  for (const tag of ["a", "b"]) {
    const o = mkOrder(`ord_rr_${tag}`, { buyerUserId: buyer._id, status: "paid", totalPaidFen: asFen(5800) });
    const p = mkPkg(`pkg_rr_${tag}`, { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyer._id, assignedWeaverId: weaver._id, orderIds: [o._id], status: "ready_to_ship", aftersaleState: "pending_review" });
    const sh = mkShipment(p._id, { fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: `kd_rr_${tag}`, trackingNo: asTrackingNo(`YTRR${tag}001`), status: "pickup_scheduled", updatedAt: T0 + (tag === "a" ? 1 : 2) });
    const rf = mkRefund(`ref_rr_${tag}`, o._id, p._id, { channel: "mp_wechat", trigger: "buyer_in_making", status: "pending_review", createdAt: T0 });
    await putMany(rrDb, [[COLLECTIONS.ORDERS, o], [COLLECTIONS.ORDER_PACKAGES, p], [COLLECTIONS.SHIPMENTS, sh], [COLLECTIONS.REFUNDS, rf]]);
  }
  const cbBatchCalls: string[] = [];
  await reconcileStuckRefundingDocs(rrDb, ports.payment, T0 + 10 * MINUTE_MS, {
    logisticsPort: { ...ports.logistics, cancelPickup: async (t: string) => { cbBatchCalls.push(t); throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "open", { state: "open" }); } },
  });
  assert.deepEqual(cbBatchCalls, ["kd_rr_a"]);
  const rrNextCalls: string[] = [];
  await reconcileStuckRefundingDocs(rrDb, ports.payment, T0 + 15 * MINUTE_MS, {
    logisticsPort: { ...ports.logistics, cancelPickup: async (t: string) => { rrNextCalls.push(t); if (t === "kd_rr_b") return; throw new Error("STILL_BAD"); } },
  });
  assert.equal(rrNextCalls[0], "kd_rr_b");

  // 7) Transient settle failure after cancelPickup success never overwrites DLQ errorMessage or bumps retryCount
  const setS = await seed("setf", "kd_setf");
  const setRef = await requestMpBuyerRefund(db, { orderId: setS.ord._id, buyerUserId: buyer._id, reason: "结算故障隔离", nowUtcMs: T0 + 90, logisticsPort: { cancelPickup: async () => { throw new Error("INIT_FAIL"); } } });
  const setDlqId = asNotificationId(`dlq_kuaidi100_cancel_refund_pickup_${setRef._id}`);
  await reconcileStuckRefundingDocs(
    new Proxy(db, {
      get(target, prop, recv) {
        if (prop === "atomicUpdate") {
          return async (col: string, id: string, guard: unknown, mutate: unknown) => {
            if (col === COLLECTIONS.NOTIFICATIONS && id === setDlqId) throw new Error("TRANSIENT_SETTLE_DB_ERR");
            return Reflect.apply(target.atomicUpdate, target, [col, id, guard, mutate]);
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as DbAdapter,
    ports.payment,
    T0 + 10 * MINUTE_MS,
    { logisticsPort: { ...ports.logistics, cancelPickup: async () => {} } },
  );
  const setDlqAfter = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, setDlqId);
  assert.deepEqual([setDlqAfter?.status, setDlqAfter?.payload?.retryCount, setDlqAfter?.payload?.errorMessage?.toString().includes("INIT_FAIL")], ["queued", 1, true]);

  // 8) Slow pickup cancels hit the 25% sub-budget and still leave budget for stuck refunding reconciliation
  const dlDb = new InMemoryDb();
  await seedCatalog(dlDb, { now: T0 });
  for (let i = 0; i < 3; i++) {
    const o = mkOrder(`ord_dl_${i}`, { buyerUserId: buyer._id, status: "paid", totalPaidFen: asFen(5800) });
    const p = mkPkg(`pkg_dl_${i}`, { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyer._id, assignedWeaverId: weaver._id, orderIds: [o._id], status: "ready_to_ship", aftersaleState: "pending_review" });
    const sh = mkShipment(p._id, { fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: `kd_dl_${i}`, trackingNo: asTrackingNo(`YTDL${i}001`), status: "pickup_scheduled", updatedAt: T0 + i });
    const rf = mkRefund(`ref_dl_${i}`, o._id, p._id, { channel: "mp_wechat", trigger: "buyer_in_making", status: "pending_review", createdAt: T0 });
    await putMany(dlDb, [[COLLECTIONS.ORDERS, o], [COLLECTIONS.ORDER_PACKAGES, p], [COLLECTIONS.SHIPMENTS, sh], [COLLECTIONS.REFUNDS, rf]]);
  }
  const dlStuckOrd = mkOrder("ord_dl_stuck", { buyerUserId: buyer._id, status: "paid", totalPaidFen: asFen(5800) });
  const dlStuckPkg = mkPkg("pkg_dl_stuck", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyer._id, assignedWeaverId: weaver._id, orderIds: [dlStuckOrd._id], status: "cancelled_made" });
  const dlStuckRef = mkRefund("ref_dl_stuck", dlStuckOrd._id, dlStuckPkg._id, { channel: "mp_wechat", trigger: "buyer_in_making", status: "refunding", createdAt: T0 });
  await putMany(dlDb, [[COLLECTIONS.ORDERS, dlStuckOrd], [COLLECTIONS.ORDER_PACKAGES, dlStuckPkg], [COLLECTIONS.REFUNDS, dlStuckRef]]);
  let slowCancelCount = 0;
  const dlRes = await reconcileStuckRefundingDocs(
    dlDb,
    { initiateRefund: async () => ({ wxRefundId: "WXDL", status: "SUCCESS" as const }), queryRefund: async () => ({ wxRefundId: "WXDL", status: "SUCCESS" as const }) },
    T0 + 10 * MINUTE_MS,
    {
      maxDurationMs: 500,
      logisticsPort: {
        ...ports.logistics,
        cancelPickup: async () => {
          slowCancelCount++;
          await new Promise((r) => setTimeout(r, 220));
          throw new Error("SLOW_FAIL");
        },
      },
    },
  );
  assert.deepEqual([slowCancelCount, dlRes.checked, dlRes.completed], [1, 1, 1]);
});

test("BP16-05 (#376) race: concurrent kept-stock QC submits (dup vs fresh, skip vs skip) allow exactly 1 winner and 1 restock via tx.get + pkg.version OCC", async () => {
  const isConflict = (err: unknown) => err instanceof AppError && (err.code === ERROR_CODES.CAS_CONFLICT || err.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY);

  // 1) Duplicate (needs_admin) racing against fresh (pending) on the same cancelled_made + pendingStockQcAt package
  const db1 = new InMemoryDb();
  await seedCatalog(db1, { now: T0 });
  const w1 = mkWeaver("usr_w_376_r1", { pool: "live", qcTier: "required" });
  const wOther = mkWeaver("usr_w_376_r1o", { pool: "live", qcTier: "required" });
  const reviewer = await upsertReviewerAccount(db1, { username: "rev_376_r1", displayName: "盲审376R1", password: "Password123!", nowUtcMs: T0 });
  const pkgOther = mkPkg("pkg_376_r1_other", { assignedWeaverId: wOther._id, status: "making", queueSeq: 1, reviewMode: "required" });
  const pkg1 = mkPkg("pkg_376_r1", { assignedWeaverId: w1._id, status: "cancelled_made", pendingStockQcAt: T0, reviewMode: "required" });
  await putMany(db1, [[COLLECTIONS.USERS, w1], [COLLECTIONS.USERS, wOther], [COLLECTIONS.ORDER_PACKAGES, pkgOther], [COLLECTIONS.ORDER_PACKAGES, pkg1]]);
  await submitFinishedWork(db1, {
    packageId: pkgOther._id, weaverId: wOther._id,
    photoSlots: { frontOnScaleCard: "cloud://376r/o-f.jpg", sidePlumpness: "cloud://376r/o-s.jpg" },
    imageHashes: ["h_376r_dup", "h_376r_o_s"], nowUtcMs: T0,
  });

  const race1 = await Promise.allSettled([
    submitFinishedWork(db1, {
      packageId: pkg1._id, weaverId: w1._id,
      photoSlots: { frontOnScaleCard: "cloud://376r/d-f.jpg", sidePlumpness: "cloud://376r/d-s.jpg" },
      imageHashes: ["h_376r_dup", "h_376r_d_s"], nowUtcMs: T0 + 100,
    }),
    submitFinishedWork(db1, {
      packageId: pkg1._id, weaverId: w1._id,
      photoSlots: { frontOnScaleCard: "cloud://376r/n-f.jpg", sidePlumpness: "cloud://376r/n-s.jpg" },
      imageHashes: ["h_376r_n_f", "h_376r_n_s"], nowUtcMs: T0 + 100,
    }),
  ]);
  const ok1 = race1.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof submitFinishedWork>>> => r.status === "fulfilled");
  const err1 = race1.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.deepEqual([ok1.length, err1.length, isConflict(err1[0]?.reason)], [1, 1, true]);
  const revs1 = await db1.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: pkg1._id, scene: "shipment_qc" });
  assert.equal(revs1.length, 1);
  assert.equal((await db1.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg1._id))?.pendingStockQcReviewId, revs1[0]!._id);

  if (revs1[0]!.status === "needs_admin") {
    await adminArbitratePhotoReview(db1, { reviewId: revs1[0]!._id, adminUserId: "usr_admin", approve: true, nowUtcMs: T0 + 200 });
  } else {
    await submitReviewerDecision(db1, { reviewId: revs1[0]!._id, reviewerId: reviewer._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 200 });
  }
  const pkg1Final = (await db1.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg1._id))!;
  assert.deepEqual([pkg1Final.pendingStockQcAt, pkg1Final.pendingStockQcReviewId, (await db1.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w1._id, "TZ-SASA-01")))?.availableQty], [undefined, undefined, 1]);

  // 2) Concurrent skip-review kept-stock submissions: only 1 archived_skip review and 1 restock
  const db2 = new InMemoryDb();
  await seedCatalog(db2, { now: T0 });
  const w2 = mkWeaver("usr_w_376_r2", { pool: "live", qcTier: "skip" });
  const pkg2 = mkPkg("pkg_376_r2", { assignedWeaverId: w2._id, status: "cancelled_made", pendingStockQcAt: T0, reviewMode: "skip" });
  await putMany(db2, [[COLLECTIONS.USERS, w2], [COLLECTIONS.ORDER_PACKAGES, pkg2]]);
  const race2 = await Promise.allSettled([
    submitFinishedWork(db2, {
      packageId: pkg2._id, weaverId: w2._id,
      photoSlots: { frontOnScaleCard: "cloud://376r/s1-f.jpg", sidePlumpness: "cloud://376r/s1-s.jpg" },
      imageHashes: ["h_376r_s1_f", "h_376r_s1_s"], nowUtcMs: T0 + 100,
    }),
    submitFinishedWork(db2, {
      packageId: pkg2._id, weaverId: w2._id,
      photoSlots: { frontOnScaleCard: "cloud://376r/s2-f.jpg", sidePlumpness: "cloud://376r/s2-s.jpg" },
      imageHashes: ["h_376r_s2_f", "h_376r_s2_s"], nowUtcMs: T0 + 100,
    }),
  ]);
  const ok2 = race2.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof submitFinishedWork>>> => r.status === "fulfilled");
  const err2 = race2.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.deepEqual([ok2.length, err2.length, isConflict(err2[0]?.reason)], [1, 1, true]);
  const revs2 = await db2.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: pkg2._id, scene: "shipment_qc" });
  assert.equal(revs2.length, 1);
  assert.equal((await db2.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(ok2[0]!.value.reviewId!)))?.status, "archived_skip");
  const pkg2Final = (await db2.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg2._id))!;
  assert.deepEqual([pkg2Final.pendingStockQcAt, pkg2Final.pendingStockQcReviewId, (await db2.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w2._id, "TZ-SASA-01")))?.availableQty], [undefined, undefined, 1]);

  // 3) /interrogate F1: reviewMode=skip racing with admin reject of needs_admin (bound & legacy) cannot commit stale archived_skip
  for (const legacyUnbound of [false, true]) {
    const db3 = new InMemoryDb();
    await seedCatalog(db3, { now: T0 });
    const w3 = mkWeaver("usr_w_376_f1", { pool: "live", qcTier: "skip", completedOrderCount: 25 });
    const w3o = mkWeaver("usr_w_376_f1o", { pool: "live", qcTier: "required" });
    const pkg3o = mkPkg("pkg_376_f1o", { assignedWeaverId: w3o._id, status: "making", queueSeq: 1, reviewMode: "required" });
    const pkg3k = mkPkg("pkg_376_f1k", { assignedWeaverId: w3._id, status: "cancelled_made", pendingStockQcAt: T0, reviewMode: "skip" });
    await putMany(db3, [[COLLECTIONS.USERS, w3], [COLLECTIONS.USERS, w3o], [COLLECTIONS.ORDER_PACKAGES, pkg3o], [COLLECTIONS.ORDER_PACKAGES, pkg3k]]);
    await submitFinishedWork(db3, {
      packageId: pkg3o._id, weaverId: w3o._id,
      photoSlots: { frontOnScaleCard: "c://3o1", sidePlumpness: "c://3o2" }, imageHashes: ["h_3f1_dup", "h_3f1_o2"], nowUtcMs: T0,
    });
    const first3 = await submitFinishedWork(db3, {
      packageId: pkg3k._id, weaverId: w3._id,
      photoSlots: { frontOnScaleCard: "c://3d1", sidePlumpness: "c://3d2" }, imageHashes: ["h_3f1_dup", "h_3f1_d2"], nowUtcMs: T0 + 100,
    });
    if (legacyUnbound) {
      await patchDoc(db3, COLLECTIONS.ORDER_PACKAGES, pkg3k._id, (p) => ({ ...p, pendingStockQcReviewId: undefined }));
    }
    let rejectedMid = false;
    const racyDb3 = new Proxy(db3, {
      get(target, prop, recv) {
        if (prop === "findWhere") {
          return async (...args: Parameters<DbAdapter["findWhere"]>) => {
            const out = await target.findWhere(...args);
            const [col, filter] = args;
            if (!rejectedMid && col === COLLECTIONS.PHOTO_REVIEWS && (filter as Record<string, unknown>).status === "rejected") {
              rejectedMid = true;
              await adminArbitratePhotoReview(db3, { reviewId: first3.reviewId!, adminUserId: "usr_admin", approve: false, rejectReason: "复图退回", nowUtcMs: T0 + 200 });
            }
            return out;
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as DbAdapter;
    await assert.rejects(
      () => submitFinishedWork(racyDb3, {
        packageId: pkg3k._id, weaverId: w3._id,
        photoSlots: { frontOnScaleCard: "c://3f1", sidePlumpness: "c://3f2" }, imageHashes: ["h_3f1_n1", "h_3f1_n2"], nowUtcMs: T0 + 200,
      }),
      isConflict,
    );
    assert.equal(await db3.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w3._id, "TZ-SASA-01")), null);
    assert.equal((await db3.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg3k._id))?.pendingStockQcAt, T0);
    // Clean retry sees priorRejectedQc and enters pending (never archived_skip)
    const retry3 = await submitFinishedWork(db3, {
      packageId: pkg3k._id, weaverId: w3._id,
      photoSlots: { frontOnScaleCard: "c://3r1", sidePlumpness: "c://3r2" }, imageHashes: ["h_3f1_r1", "h_3f1_r2"], nowUtcMs: T0 + 300,
    });
    assert.equal((await db3.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(retry3.reviewId!)))?.status, "pending");
  }

  // 4) /interrogate F2: concurrent qcRejectCooldownOrders elevation blocks kept-stock archived_skip in tx
  const db4 = new InMemoryDb();
  await seedCatalog(db4, { now: T0 });
  const w4 = mkWeaver("usr_w_376_f2", { pool: "live", qcTier: "skip", completedOrderCount: 25 });
  const rev4 = await upsertReviewerAccount(db4, { username: "rev_376_f2", displayName: "盲审376F2", password: "Password123!", nowUtcMs: T0 });
  const pkg4n = mkPkg("pkg_376_f2n", { assignedWeaverId: w4._id, status: "making", queueSeq: 1, reviewMode: "required" });
  const pkg4k = mkPkg("pkg_376_f2k", { assignedWeaverId: w4._id, status: "cancelled_made", pendingStockQcAt: T0, reviewMode: "skip" });
  await putMany(db4, [[COLLECTIONS.USERS, w4], [COLLECTIONS.ORDER_PACKAGES, pkg4n], [COLLECTIONS.ORDER_PACKAGES, pkg4k]]);
  const sub4n = await submitFinishedWork(db4, {
    packageId: pkg4n._id, weaverId: w4._id,
    photoSlots: { frontOnScaleCard: "c://4n1", sidePlumpness: "c://4n2" }, imageHashes: ["h_4n1", "h_4n2"], nowUtcMs: T0,
  });
  let cooledMid = false;
  const racyDb4 = new Proxy(db4, {
    get(target, prop, recv) {
      if (prop === "get") {
        return async (...args: Parameters<DbAdapter["get"]>) => {
          const out = await target.get(...args);
          if (!cooledMid && args[0] === COLLECTIONS.USERS && args[1] === w4._id) {
            cooledMid = true;
            await submitReviewerDecision(db4, { reviewId: sub4n.reviewId!, reviewerId: rev4._id, verdict: "reject", partTags: ["五官歪斜"], dwellMs: 2500, nowUtcMs: T0 + 100 });
          }
          return out;
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as DbAdapter;
  await assert.rejects(
    () => submitFinishedWork(racyDb4, {
      packageId: pkg4k._id, weaverId: w4._id,
      photoSlots: { frontOnScaleCard: "c://4k1", sidePlumpness: "c://4k2" }, imageHashes: ["h_4k1", "h_4k2"], nowUtcMs: T0 + 100,
    }),
    isConflict,
  );
  assert.equal(await db4.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w4._id, "TZ-SASA-01")), null);

  // 5) /interrogate F3 & F4: foreign/dangling/rejected pendingStockQcReviewId self-heals on submit and never wedges valid open-review approval
  const db5 = new InMemoryDb();
  await seedCatalog(db5, { now: T0 });
  const w5 = mkWeaver("usr_w_376_f3", { pool: "live", qcTier: "required" });
  const rev5 = await upsertReviewerAccount(db5, { username: "rev_376_f3", displayName: "盲审376F3", password: "Password123!", nowUtcMs: T0 });
  const foreignRevId = asPhotoReviewId("rev_376_foreign_approved");
  const deadRevId = asPhotoReviewId("rev_376_dead_rejected");
  const openLegacyRevId = asPhotoReviewId("rev_376_open_legacy");
  const pkg5a = mkPkg("pkg_376_f3a", { assignedWeaverId: w5._id, status: "cancelled_made", pendingStockQcAt: T0, pendingStockQcReviewId: foreignRevId, reviewMode: "required" });
  const pkg5b = mkPkg("pkg_376_f3b", { assignedWeaverId: w5._id, status: "cancelled_made", pendingStockQcAt: T0, pendingStockQcReviewId: deadRevId, reviewMode: "required" });
  const mkRevDoc = (id: PhotoReviewDoc["_id"], targetId: OrderPackageDoc["_id"], status: PhotoReviewDoc["status"]): PhotoReviewDoc => ({
    _id: id, scene: "shipment_qc", targetId, weaverId: w5._id, skuCode: asSkuCode("TZ-SASA-01"),
    photoSlots: { frontOnScaleCard: `c://5/${id}/f`, sidePlumpness: `c://5/${id}/s` },
    photoFileIds: [`c://5/${id}/f`, `c://5/${id}/s`], imageHashes: [`h_${id}_f`, `h_${id}_s`],
    duplicateFlag: false, isCalibrationSample: false, requiredVotes: 1, slaDeadlineAt: T0 + 2 * HOUR_MS, voteCount: 0, status, version: 1, createdAt: T0 + 10,
  });
  await putMany(db5, [
    [COLLECTIONS.USERS, w5],
    [COLLECTIONS.ORDER_PACKAGES, pkg5a],
    [COLLECTIONS.ORDER_PACKAGES, pkg5b],
    [COLLECTIONS.PHOTO_REVIEWS, mkRevDoc(foreignRevId, asPackageId("pkg_other_unrelated"), "approved")],
    [COLLECTIONS.PHOTO_REVIEWS, mkRevDoc(deadRevId, pkg5b._id, "rejected")],
    [COLLECTIONS.PHOTO_REVIEWS, mkRevDoc(openLegacyRevId, pkg5b._id, "pending")],
  ]);
  const sub5a = await submitFinishedWork(db5, {
    packageId: pkg5a._id, weaverId: w5._id,
    photoSlots: { frontOnScaleCard: "c://5a/f", sidePlumpness: "c://5a/s" }, imageHashes: ["h_5a_f", "h_5a_s"], nowUtcMs: T0 + 50,
  });
  assert.equal((await db5.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg5a._id))?.pendingStockQcReviewId, sub5a.reviewId);
  await submitReviewerDecision(db5, { reviewId: openLegacyRevId, reviewerId: rev5._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 60 });
  const pkg5bFinal = (await db5.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg5b._id))!;
  assert.deepEqual([pkg5bFinal.pendingStockQcAt, pkg5bFinal.pendingStockQcReviewId, (await db5.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w5._id, "TZ-SASA-01")))?.availableQty], [undefined, undefined, 1]);
});
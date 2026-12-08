import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  WEAVER_DEPOSIT_FEN,
  ZERO_FEN,
  asFen,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type SettlementBatchDoc,
  type UserDoc,
  type WeaverAccountDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  WxCloudDbAdapter,
  accrueSettledPackage,
  cancelWeeklyYarnClaim,
  commitDouyinImport,
  confirmSettlementBatchPaid,
  createMockExternalPorts,
  createMpBuyerOrder,
  createSettlementBatchAndExportBankCsv,
  debitYarnPoolAtomic,
  encryptBankCard,
  handleWxPaySuccessWebhook,
  loginOrMergeUser,
  postLedgerEntry,
  reconcileAllWeaverAccounts,
  reconcileWeaverAccount,
  recordWeaverDeposit,
  requestMpBuyerRefund,
  requestWeaverExit,
  resolvePendingRefundByAdmin,
  respondDispatchOffer,
  submitWeeklyYarnClaim,
  sweepSettleEligiblePackages,
  voidSettlementBatch,
  weaverAccountId,
  type DbAdapter,
  type WxCloudDatabase,
} from "../index.ts";
import {
  T0,
  TEST_BANK_KEY,
  createHarness,
  makeMockWxDb,
  mkAddr,
  mkOffer,
  mkOrder,
  mkPayment,
  mkPkg,
  mkRefund,
  mkWeaver,
  mkYarn,
  seedCatalog,
} from "./_helpers.ts";

function wrapTxLedgerInsertFail(db: InMemoryDb, errorMessage: string): DbAdapter {
  return {
    get: db.get.bind(db),
    find: db.find.bind(db),
    findWhere: db.findWhere.bind(db),
    insert: db.insert.bind(db),
    put: db.put.bind(db),
    atomicUpdate: db.atomicUpdate.bind(db),
    remove: db.remove.bind(db),
    async transaction<T>(fn: (tx: DbAdapter) => Promise<T>): Promise<T> {
      return db.transaction(async (realTx) => {
        const faultyTx: DbAdapter = {
          get: realTx.get.bind(realTx),
          find: realTx.find.bind(realTx),
          findWhere: realTx.findWhere.bind(realTx),
          put: realTx.put.bind(realTx),
          atomicUpdate: realTx.atomicUpdate.bind(realTx),
          remove: realTx.remove.bind(realTx),
          transaction: async (inner) => inner(faultyTx),
          async insert(col, doc) {
            if (col === COLLECTIONS.LEDGER_ENTRIES) throw new Error(errorMessage);
            return realTx.insert(col, doc);
          },
        };
        return fn(faultyTx);
      });
    },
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
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, i) => handleWxPaySuccessWebhook(db, { orderId: order._id, wxTransactionId: `WX_TX_DUP_${i}`, nowUtcMs: T0 + 100 })),
  );
  assert.equal(results.filter((r) => !r.alreadyProcessed).length, 1);
  assert.equal(new Set(results.map((r) => r.packageId)).size, 1);
  assert.equal((await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true)).length, 1);
});

test("#6: Pre-making instant refund racing against weaver accept cannot refund AND keep making", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r6", phone: "13930000003", nowUtcMs: T0 })).user;
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_r6", phone: "13930000004", nowUtcMs: T0 })).user;

  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_r6", { buyerUserId: buyer._id }));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_r6", { orderIds: ["ord_r6"], buyerUserId: buyer._id, assignedWeaverId: weaver._id, status: "offered" }));
  await db.insert(COLLECTIONS.DISPATCH_OFFERS, mkOffer("offer_pkg_r6_1", "pkg_r6", weaver._id, { expireAt: T0 + DAY_MS }));

  const [acceptSettled, refundSettled] = await Promise.allSettled([
    respondDispatchOffer(db, { packageId: "pkg_r6", weaverId: weaver._id, action: "accept", nowUtcMs: T0 + 50 }),
    requestMpBuyerRefund(db, { orderId: "ord_r6", buyerUserId: buyer._id, reason: "手滑取消", paymentPort: ports.payment, nowUtcMs: T0 + 50 }),
  ]);

  const pkgFinal = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_r6"))!;
  if (pkgFinal.status === "making") {
    assert.equal(acceptSettled.status, "fulfilled");
    assert.equal(ports.logs.refunds.length, 0);
    assert.equal(refundSettled.status, "rejected");
  } else {
    assert.equal(pkgFinal.status, "cancelled_full");
    assert.equal(ports.logs.refunds.length, 1);
  }
});

test("#7: resolvePendingRefundByAdmin validates package-status branch BEFORE calling WeChat Pay refund", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_r7", phone: "13930000005", nowUtcMs: T0 })).user;
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_r7", { buyerUserId: buyer._id }));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_r7", { orderIds: ["ord_r7"], buyerUserId: buyer._id, itemsSnapshot: [], status: "shipped" }));
  await db.insert(COLLECTIONS.REFUNDS, mkRefund("ref_r7_invalid", "ord_r7", "pkg_r7", { trigger: "buyer_return_7d", weaverCraftPolicy: "forfeit_craft_only", reason: "未签收申请7天退货" }));

  await assert.rejects(
    () => resolvePendingRefundByAdmin(db, { refundId: "ref_r7_invalid", adminUserId: "usr_admin", approve: true, paymentPort: ports.payment, nowUtcMs: T0 + 1000 }),
    (err: any) => err?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  assert.equal(ports.logs.refunds.length, 0);
  assert.equal((await db.get<any>(COLLECTIONS.REFUNDS, "ref_r7_invalid")).status, "pending_review");
});

test("#8: Bank payout export blocks next-day duplicate batch while an exported batch is unpaid", async () => {
  const db = new InMemoryDb();
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r8", phone: "13930000006", nowUtcMs: T0 })).user;
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, weaver._id, () => true, (u) => ({ ...u, weaverNo: "WV-R8", realName: "林织女", bankCardEncrypted: "6222021234560008" }));
  await accrueSettledPackage(db, { packageId: "pkg_r8_1", weaverId: weaver._id, craftFeeFen: asFen(3000), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: asFen(500), nowUtcMs: T0 });

  const b1 = await createSettlementBatchAndExportBankCsv(db, T0);
  assert.equal(b1.payeeCount, 1);
  assert.equal(b1.totalAmountFen, asFen(3000));
  await assert.rejects(() => createSettlementBatchAndExportBankCsv(db, T0 + DAY_MS), (err: any) => err?.code === ERROR_CODES.CAS_CONFLICT);

  await confirmSettlementBatchPaid(db, b1.batchId, T0 + 10_000);
  const b2 = await createSettlementBatchAndExportBankCsv(db, T0 + DAY_MS);
  assert.equal(b2.payeeCount, 0);
  assert.equal(b2.totalAmountFen, ZERO_FEN);
});

test("#9 & #10: Concurrent yarn claim debits once and transactional ledger rolls back completely on insert failure", async () => {
  const db = new InMemoryDb();
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r9", phone: "13930000007", nowUtcMs: T0 })).user;
  await accrueSettledPackage(db, { packageId: "pkg_r9_1", weaverId: weaver._id, craftFeeFen: asFen(5000), weaverShipShareFen: ZERO_FEN, yarnPoolAccrualFen: asFen(5000), nowUtcMs: T0 });

  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      debitYarnPoolAtomic(db, { claimId: "claim_r9_dup", weaverId: weaver._id, totalQty: 3, hasMaterialPack: false, materialsCostFen: asFen(1200), shippingFeeFen: asFen(250), nowUtcMs: T0 + 100 }),
    ),
  );
  assert.equal(results.filter((r) => r.posted).length, 1);
  assert.equal(results.filter((r) => r.alreadyExists).length, 3);
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaver._id)))?.yarnPoolBalanceFen, asFen(3550));
  assert.equal((await reconcileWeaverAccount(db, weaver._id)).ok, true);

  const crashingDb = wrapTxLedgerInsertFail(db, "Simulated CloudBase timeout on ledger insert");
  await assert.rejects(
    () => postLedgerEntry(crashingDb, {
      _id: "yarn_out:claim_crash_rollback",
      eventType: "yarn_out",
      bizId: "claim_crash_rollback",
      payeeId: weaver._id,
      lines: [
        { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: weaver._id, debitFen: asFen(1000), creditFen: ZERO_FEN },
        { accountCode: LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE, debitFen: ZERO_FEN, creditFen: asFen(1000) },
      ],
      memo: "crash test",
      createdAt: T0 + 200,
    }),
    /Simulated CloudBase timeout/,
  );
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaver._id)))?.yarnPoolBalanceFen, asFen(3550));
  assert.equal((await reconcileWeaverAccount(db, weaver._id)).ok, true);
});

test("#11: sweepSettleEligiblePackages rolls back settled_ready to signed if ledger accrual fails", async () => {
  const db = new InMemoryDb();
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r11", phone: "13930000008", nowUtcMs: T0 })).user;
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_r11_tx", {
    orderIds: ["ord_r11"], assignedWeaverId: weaver._id, status: "signed", dispatchableAt: T0 - 10 * DAY_MS, signedAt: T0 - 8 * DAY_MS, settleEligibleAt: T0 - DAY_MS,
  }));

  const failSweep = await sweepSettleEligiblePackages(wrapTxLedgerInsertFail(db, "Transient ledger write error"), T0);
  assert.equal(failSweep.settledReadyCount, 0);
  assert.equal(failSweep.failedCount, 1);
  assert.match(failSweep.failedPackages[0]!.error, /Transient ledger write error/);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_r11_tx"))?.status, "signed");

  const okSweep = await sweepSettleEligiblePackages(db, T0 + 1000);
  assert.equal(okSweep.settledReadyCount, 1);
  assert.equal(okSweep.failedCount, 0);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_r11_tx"))?.status, "settled_ready");
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaver._id)))?.payableBalanceFen, asFen(2800));
});

test("#12: Concurrent Douyin CSV commits claim externalOrderIndex first and NEVER create duplicate packages", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const row = {
    externalOrderId: "DY_RACE_20261129_01", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800,
    province: "浙江省", city: "宁波市", maskedName: "林**", maskedPhone: "139****0001", orderStatus: "paid" as const,
  };
  const results = await Promise.all(
    Array.from({ length: 4 }, () => commitDouyinImport(db, { orderRows: [row], confirmZeroRefundsToday: true, dispatchableAtMs: T0 + DAY_MS, nowUtcMs: T0 })),
  );
  assert.equal(results.reduce((s, r) => s + r.createdPackages, 0), 1);
  assert.equal((await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true)).length, 1);
});

test("#13: Legacy deposit exit uses deterministic outRefundNo (no timestamp) across retries", async () => {
  const db = new InMemoryDb();
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r13", phone: "13930000009", nowUtcMs: T0 })).user;
  await db.insert(COLLECTIONS.PAYMENTS, mkPayment("DEP_r13", { buyerUserId: weaver._id, mchId: "MCH_PROD", amountFen: WEAVER_DEPOSIT_FEN, status: "paid", paidAt: T0 - DAY_MS }));
  await recordWeaverDeposit(db, weaver._id, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, T0 - DAY_MS);

  const seen: string[] = [];
  let failOnce = true;
  const flakyPort = {
    async initiateRefund(req: { outRefundNo: string }) {
      seen.push(req.outRefundNo);
      if (failOnce) { failOnce = false; throw new Error("Simulated WeChat Pay timeout"); }
      return { wxRefundId: "WX_REF_DEP_OK" };
    },
  };
  await assert.rejects(() => requestWeaverExit(db, { weaverId: weaver._id, paymentPort: flakyPort, nowUtcMs: T0 }), /Simulated WeChat Pay timeout/);
  const ok = await requestWeaverExit(db, { weaverId: weaver._id, paymentPort: flakyPort, nowUtcMs: T0 + 60_000 });
  assert.equal(ok.refundedFen, WEAVER_DEPOSIT_FEN);
  assert.deepEqual(seen, ["REF_DEP_pay_DEP_r13", "REF_DEP_pay_DEP_r13"]);
});

test("Blast-radius proof: WxCloudDbAdapter.transaction runs re-entrant postLedgerEntry + atomicUpdate inside ONE runTransaction", async () => {
  const mem = new InMemoryDb();
  let runTxCalls = 0;
  const innerWx = makeMockWxDb(mem);
  const countedWx: WxCloudDatabase = {
    collection: (n) => innerWx.collection(n),
    async runTransaction<T>(fn: (tx: WxCloudDatabase) => Promise<T>): Promise<T> {
      runTxCalls++;
      return fn(countedWx);
    },
  };
  const adapter = new WxCloudDbAdapter(countedWx);
  await adapter.transaction(async (tx) => {
    await accrueSettledPackage(tx, { packageId: "pkg_wx_tx_1", weaverId: "usr_wx_1", craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: asFen(600), nowUtcMs: T0 });
  });
  assert.equal(runTxCalls, 1);
  const acc = await adapter.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_wx_1"));
  assert.equal(acc?.payableBalanceFen, asFen(2800));
  assert.equal(acc?.yarnPoolBalanceFen, asFen(600));
});

test("Interrogate A1/A3/A4/B5: InMemoryDb forbids find/findWhere in tx, isolates uncommitted writes & rollbacks, and 0-payee batch never deadlocks", async () => {
  const db = new InMemoryDb();
  await assert.rejects(
    () => db.transaction(async (tx) => tx.findWhere(COLLECTIONS.ORDER_PACKAGES, { status: "signed" })),
    (err: any) => err?.code === ERROR_CODES.FORBIDDEN,
  );

  await accrueSettledPackage(db, { packageId: "pkg_iso_1", weaverId: "usr_iso_1", craftFeeFen: asFen(2000), weaverShipShareFen: ZERO_FEN, yarnPoolAccrualFen: asFen(2000), nowUtcMs: T0 });
  let sawDirtyRead = false;
  let resumeTx!: () => void;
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
  assert.equal(sawDirtyRead, false);
  assert.ok(await db.get(COLLECTIONS.CONFIG, "unrelated_doc"));

  // A4: Empty 0-payee batch on Day 1 marks paid & never blocks Day 2 payout
  const emptyBatch = await createSettlementBatchAndExportBankCsv(db, T0);
  assert.equal(emptyBatch.payeeCount, 0);
  assert.equal((await db.get<any>(COLLECTIONS.SETTLEMENT_BATCHES, emptyBatch.batchId)).status, "paid");

  await db.insert(COLLECTIONS.USERS, mkWeaver("usr_iso_1", { phone: "13940000001", verifyLevel: "full", realName: "陈不锁", bankCardEncrypted: "6222020000000001" }));
  const day2 = await createSettlementBatchAndExportBankCsv(db, T0 + DAY_MS);
  assert.equal(day2.payeeCount, 1);
  assert.equal(day2.totalAmountFen, asFen(2000));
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
  assert.equal(r3.status, "fulfilled");
  assert.equal(r10.status, "rejected");

  await cancelWeeklyYarnClaim(db, { claimId: (r3 as PromiseFulfilledResult<{ _id: string }>).value._id, weaverId: weaver._id, nowUtcMs: T0 + 200 });
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaver._id)))?.yarnPoolBalanceFen, asFen(1500));
});

test("Interrogate B1/B2/B3/B6: Refund gateway failure -> retryable failed, making logistics_loss blocked, concurrent weaver exits converge", async () => {
  const db = new InMemoryDb();
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_b12", phone: "13940000003", nowUtcMs: T0 })).user;
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_b12", phone: "13940000004", nowUtcMs: T0 })).user;

  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_b1", { buyerUserId: buyer._id }));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_b1", { orderIds: ["ord_b1"], buyerUserId: buyer._id, itemsSnapshot: [], status: "waiting_dispatch", attemptCount: 0 }));

  let failOnce = true;
  const flakyPort = {
    async initiateRefund() {
      if (failOnce) { failOnce = false; throw new Error("WX_PAY_502"); }
      return { wxRefundId: "WX_REF_RETRY_OK" };
    },
  };
  await assert.rejects(
    () => requestMpBuyerRefund(db, { orderId: "ord_b1", buyerUserId: buyer._id, reason: "拍错了", paymentPort: flakyPort, nowUtcMs: T0 + 100 }),
    /WX_PAY_502/,
  );
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, "ord_b1"))?.status, "paid");
  const refs = await db.find<any>(COLLECTIONS.REFUNDS, (r) => r.orderId === "ord_b1");
  assert.equal(refs.length, 1);
  assert.equal(refs[0]!.status, "failed");

  const retried = await resolvePendingRefundByAdmin(db, { refundId: refs[0]!._id, adminUserId: "usr_admin", approve: true, paymentPort: flakyPort, nowUtcMs: T0 + 200 });
  assert.equal(retried.status, "succeeded");
  assert.equal(retried.wxRefundId, "WX_REF_RETRY_OK");
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, "ord_b1"))?.status, "refunded");

  // B3: logistics_loss on making blocked
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_b3", { buyerUserId: buyer._id }));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_b3", { orderIds: ["ord_b3"], buyerUserId: buyer._id, assignedWeaverId: weaver._id, itemsSnapshot: [], status: "making" }));
  await assert.rejects(
    () => requestMpBuyerRefund(db, { orderId: "ord_b3", buyerUserId: buyer._id, trigger: "logistics_loss", reason: "伪造丢件", nowUtcMs: T0 + 300 }),
    (err: any) => err?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  // B6: Concurrent requestWeaverExit refunds legacy deposit once & reconciles
  const wB6 = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_b6", phone: "13940000009", nowUtcMs: T0 })).user;
  await db.insert(COLLECTIONS.PAYMENTS, mkPayment("DEP_b6", { buyerUserId: wB6._id, mchId: "MCH_PROD", amountFen: WEAVER_DEPOSIT_FEN, status: "paid", paidAt: T0 - DAY_MS }));
  await recordWeaverDeposit(db, wB6._id, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, T0 - DAY_MS);
  const okPort = { async initiateRefund() { return { wxRefundId: "WX_DEP_B6" }; } };
  const [e1, e2] = await Promise.all([
    requestWeaverExit(db, { weaverId: wB6._id, paymentPort: okPort, nowUtcMs: T0 + 400 }),
    requestWeaverExit(db, { weaverId: wB6._id, paymentPort: okPort, nowUtcMs: T0 + 400 }),
  ]);
  assert.equal(e1.refundedFen + e2.refundedFen, WEAVER_DEPOSIT_FEN);
  assert.equal((await reconcileWeaverAccount(db, wB6._id)).ok, true);
});

test("Defect #1 regression: confirmSettlementBatchPaid vs voidSettlementBatch race and confirming crash-recovery", async () => {
  // 1) Racing Promise.allSettled([confirm, void]) & interleaved void during confirm never produce voided + payout
  const db1 = new InMemoryDb();
  const card = encryptBankCard("6214830012348821", TEST_BANK_KEY);
  await db1.put(COLLECTIONS.USERS, mkWeaver("usr_race_w1", { realName: "林芳", bankName: "招行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));
  await db1.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_race_1", { assignedWeaverId: "usr_race_w1", status: "settled_ready", reviewMode: "skip" }));
  await accrueSettledPackage(db1, { packageId: "pkg_race_1", weaverId: "usr_race_w1", craftFeeFen: asFen(2800), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 });
  const exp1 = await createSettlementBatchAndExportBankCsv(db1, T0, TEST_BANK_KEY);

  const [cRes, vRes] = await Promise.allSettled([
    confirmSettlementBatchPaid(db1, exp1.batchId, T0 + 10),
    voidSettlementBatch(db1, { batchId: exp1.batchId, reason: "同时点作废", now: T0 + 11 }),
  ]);
  assert.equal(cRes.status, "fulfilled");
  assert.equal(vRes.status, "rejected");
  assert.equal((vRes as PromiseRejectedResult).reason?.code, ERROR_CODES.INVALID_STATE_TRANSITION);
  assert.equal((await db1.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, exp1.batchId))?.status, "paid");
  assert.equal((await reconcileAllWeaverAccounts(db1)).ok, true);

  // 2) If void wins before confirm's atomic claim, confirm rejects cleanly with 0 payouts & full re-export
  const db2 = new InMemoryDb();
  await db2.put(COLLECTIONS.USERS, mkWeaver("usr_race_w2", { realName: "沈巧", bankName: "工行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));
  await db2.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_race_2", { assignedWeaverId: "usr_race_w2", status: "settled_ready", reviewMode: "skip" }));
  await accrueSettledPackage(db2, { packageId: "pkg_race_2", weaverId: "usr_race_w2", craftFeeFen: asFen(3200), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 });
  const exp2 = await createSettlementBatchAndExportBankCsv(db2, T0, TEST_BANK_KEY);
  await voidSettlementBatch(db2, { batchId: exp2.batchId, reason: "银行未汇出", now: T0 + 1 });
  await assert.rejects(
    () => confirmSettlementBatchPaid(db2, exp2.batchId, T0 + 2),
    (err: any) => err?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  assert.equal((await db2.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.eventType === "payout")).length, 0);
  assert.equal((await db2.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_race_w2")))?.payableBalanceFen, asFen(3200));
  const reExport = await createSettlementBatchAndExportBankCsv(db2, T0 + 3, TEST_BANK_KEY);
  assert.equal(reExport.totalAmountFen, asFen(3200));

  // 3) Confirming crash-recovery: visible in openSettlementBatches, blocks void/export/conflicting failedWeaverIds, and finishes idempotently
  const h = createHarness();
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_rec_1", { realName: "赵一", bankName: "招行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_rec_2", { realName: "钱二", bankName: "工行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));
  for (const [wid, pid, amt] of [["usr_rec_1", "pkg_rec_1", 2800], ["usr_rec_2", "pkg_rec_2", 3200]] as const) {
    await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { assignedWeaverId: wid, status: "settled_ready", reviewMode: "skip" }));
    await accrueSettledPackage(h.db, { packageId: pid, weaverId: wid, craftFeeFen: asFen(amt), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 });
  }
  const exp3 = await createSettlementBatchAndExportBankCsv(h.db, T0, h.bankKey);
  await h.db.atomicUpdate<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, exp3.batchId, () => true, (b) => ({
    ...b,
    status: "confirming",
    confirmingAt: T0 + 100,
    items: b.items.map((it) => (it.weaverId === "usr_rec_2" ? { ...it, status: "failed", failReason: "退票" } : it)),
  }));
  assert.ok((await h.admin("admin.overview")).openSettlementBatches.some((b: SettlementBatchDoc) => b._id === exp3.batchId && b.status === "confirming"));
  await assert.rejects(() => voidSettlementBatch(h.db, { batchId: exp3.batchId, reason: "尝试作废confirming", now: T0 + 200 }), (e: any) => e?.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  await assert.rejects(() => createSettlementBatchAndExportBankCsv(h.db, T0 + 300, h.bankKey), (e: any) => e?.code === ERROR_CODES.CAS_CONFLICT);
  await assert.rejects(() => confirmSettlementBatchPaid(h.db, exp3.batchId, T0 + 400, { failedWeaverIds: ["usr_rec_1"] }), (e: any) => e?.code === ERROR_CODES.CAS_CONFLICT);

  const resumed = await confirmSettlementBatchPaid(h.db, exp3.batchId, T0 + 500);
  assert.deepEqual(resumed, { paidPayees: 1, failedPayees: 1, settledPackages: 1 });
  assert.equal((await h.db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, exp3.batchId))?.status, "paid");
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_rec_2")))?.payableBalanceFen, asFen(3200));
  assert.equal((await reconcileAllWeaverAccounts(h.db)).ok, true);
});

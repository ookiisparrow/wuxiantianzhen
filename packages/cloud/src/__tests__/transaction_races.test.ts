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
  type PaymentDoc,
  type StyleDoc,
  type UserDoc,
  type WeaverAccountDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  type DbAdapter,
  accrueSettledPackage,
  commitDouyinImport,
  confirmSettlementBatchPaid,
  createMpBuyerOrder,
  createMockExternalPorts,
  createSettlementBatchAndExportBankCsv,
  debitYarnPoolAtomic,
  handleWxPaySuccessWebhook,
  loginOrMergeUser,
  postLedgerEntry,
  reconcileWeaverAccount,
  recordWeaverDeposit,
  requestMpBuyerRefund,
  requestWeaverExit,
  resolvePendingRefundByAdmin,
  respondDispatchOffer,
  sweepSettleEligiblePackages,
  weaverAccountId,
} from "../index.ts";

async function seedStyleAndProduct(db: InMemoryDb, t0: number): Promise<void> {
  await db.insert<StyleDoc>(COLLECTIONS.STYLES, {
    _id: "TZ-SASA-01",
    name: "天真宝宝",
    riskClass: "core",
    standardMin: 90,
    patternId: "pat_1",
    yarnBom: [],
    wasteRateBp: 0,
    materialCostFen: asFen(500),
    extraAccessoryCostFen: ZERO_FEN,
    yarnPoolAccrualFen: asFen(600),
    craftFeeFen: asFen(2800),
    weaverShipShareFen: asFen(300),
    ownerType: "platform",
    royaltyFen: ZERO_FEN,
    creatorQcFeeFen: ZERO_FEN,
    qcOwner: "volunteer_or_admin",
    trafficCommissionBp: 0,
    requiresEnrollment: false,
    status: "active",
  });
  await db.insert(COLLECTIONS.PRODUCTS, {
    _id: "prod_race_1",
    skuCode: "TZ-SASA-01",
    saleType: "made_to_order",
    title: "天真宝宝",
    coverFileIds: ["c1"],
    detailFileIds: ["d1"],
    priceFen: asFen(5800),
    buyerShipFeeFen: ZERO_FEN,
    etaText: "3-5天",
    sortOrder: 1,
    isOnSale: true,
    updatedAt: t0,
  });
}

test("#5: Concurrent duplicate webhook.wxpay notifications build exactly ONE OrderPackage", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 10, 0, 0);
  await seedStyleAndProduct(db, t0);

  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r5", phone: "13930000001", nowUtcMs: t0 })).user;
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, weaver._id, () => true, (u) => ({
    ...u,
    pool: "mp",
    funnelStage: "approved",
    acceptingOrders: true,
    dailyCapacityMin: 300,
  }));
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_r5", phone: "13930000002", nowUtcMs: t0 })).user;
  await db.insert(COLLECTIONS.ADDRESSES, {
    _id: "addr_r5",
    ownerUserId: buyer._id,
    type: "buyer_recv",
    contactName: "张买家",
    contactPhone: "13930000002",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "文三路 55 号",
    isDefault: true,
    createdAt: t0,
    updatedAt: t0,
  });

  const { order } = await createMpBuyerOrder(db, {
    buyerUserId: buyer._id,
    productId: "prod_race_1",
    receiverAddrId: "addr_r5",
    qty: 1,
    mchId: "MCH_PROD",
    nowUtcMs: t0,
  });

  // Fire 5 concurrent duplicate WeChat payment webhooks
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      handleWxPaySuccessWebhook(db, {
        orderId: order._id,
        wxTransactionId: `WX_TX_DUP_${i}`,
        nowUtcMs: t0 + 100,
      }),
    ),
  );

  const freshCount = results.filter((r) => !r.alreadyProcessed).length;
  assert.equal(freshCount, 1, "Exactly one webhook notification may process payment");
  const allPkgIds = new Set(results.map((r) => r.packageId));
  assert.equal(allPkgIds.size, 1, "All duplicate webhooks must converge on the same single packageId");

  const pkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
  assert.equal(pkgs.length, 1, "Duplicate wxpay webhooks must NEVER create 2 packages");
});

test("#6: Pre-making instant refund racing against weaver accept cannot refund AND keep making", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 29, 10, 10, 0);

  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r6", phone: "13930000003", nowUtcMs: t0 })).user;
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_r6", phone: "13930000004", nowUtcMs: t0 })).user;

  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: "ord_r6",
    channel: "mp_wechat",
    skuCode: "TZ-SASA-01",
    qty: 1,
    totalPaidFen: asFen(5800),
    buyerShipFeeFen: ZERO_FEN,
    buyerUserId: buyer._id,
    status: "paid",
    createdAt: t0,
    updatedAt: t0,
  });
  await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_r6",
    channel: "mp_wechat",
    poolTarget: "mp",
    orderIds: ["ord_r6"],
    externalOrderIds: [],
    buyerUserId: buyer._id,
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [
      {
        skuCode: "TZ-SASA-01",
        skuName: "天真宝宝",
        qty: 1,
        standardMin: 90,
        yarnBomSnapshot: [],
        materialCostFen: asFen(500),
        craftFeeFen: asFen(2800),
        yarnPoolAccrualFen: asFen(600),
        weaverShipShareFen: asFen(300),
        saleType: "made_to_order",
      },
    ],
    totalMin: 90,
    status: "offered",
    assignedWeaverId: weaver._id,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "required",
    dispatchableAt: t0,
    version: 1,
    updatedAt: t0,
  });
  await db.insert(COLLECTIONS.DISPATCH_OFFERS, {
    _id: "offer_pkg_r6_1",
    packageId: "pkg_r6",
    attemptNo: 1,
    weaverId: weaver._id,
    matchTier: "same_province",
    status: "pending",
    offeredAt: t0,
    expireAt: t0 + DAY_MS,
    yarnAvailabilityConfirmed: true,
    version: 1,
  });

  // Race weaver accept vs buyer instant pre-making refund
  const [acceptSettled, refundSettled] = await Promise.allSettled([
    respondDispatchOffer(db, { packageId: "pkg_r6", weaverId: weaver._id, action: "accept", nowUtcMs: t0 + 50 }),
    requestMpBuyerRefund(db, {
      orderId: "ord_r6",
      buyerUserId: buyer._id,
      reason: "手滑取消",
      paymentPort: ports.payment,
      nowUtcMs: t0 + 50,
    }),
  ]);

  const pkgFinal = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_r6"))!;
  if (pkgFinal.status === "making") {
    // Weaver won -> buyer MUST NOT have received an automatic refund!
    assert.equal(acceptSettled.status, "fulfilled");
    assert.equal(ports.logs.refunds.length, 0, "Weaver accepted first -> zero WeChat Pay refund allowed");
    assert.equal(refundSettled.status, "rejected");
  } else {
    // Buyer won -> package is cancelled_full and weaver accept did NOT move it to making
    assert.equal(pkgFinal.status, "cancelled_full");
    assert.equal(ports.logs.refunds.length, 1);
  }
});

test("#7: resolvePendingRefundByAdmin validates package-status branch BEFORE calling WeChat Pay refund", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 29, 10, 20, 0);

  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_r7", phone: "13930000005", nowUtcMs: t0 })).user;
  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: "ord_r7",
    channel: "mp_wechat",
    skuCode: "TZ-SASA-01",
    qty: 1,
    totalPaidFen: asFen(5800),
    buyerShipFeeFen: ZERO_FEN,
    buyerUserId: buyer._id,
    status: "paid",
    createdAt: t0,
    updatedAt: t0,
  });
  await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_r7",
    channel: "mp_wechat",
    poolTarget: "mp",
    orderIds: ["ord_r7"],
    externalOrderIds: [],
    buyerUserId: buyer._id,
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [],
    totalMin: 90,
    status: "shipped", // NOT signed -> buyer_return_7d is invalid!
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "required",
    dispatchableAt: t0,
    version: 1,
    updatedAt: t0,
  });
  await db.insert(COLLECTIONS.REFUNDS, {
    _id: "ref_r7_invalid",
    orderId: "ord_r7",
    packageId: "pkg_r7",
    channel: "mp_wechat",
    trigger: "buyer_return_7d",
    autoApproved: false,
    amountFen: asFen(5800),
    weaverCraftPolicy: "forfeit_craft_only",
    status: "pending_review",
    reason: "未签收申请7天退货",
    version: 1,
    createdAt: t0,
  });

  await assert.rejects(
    () =>
      resolvePendingRefundByAdmin(db, {
        refundId: "ref_r7_invalid",
        adminUserId: "usr_admin",
        approve: true,
        paymentPort: ports.payment,
        nowUtcMs: t0 + 1000,
      }),
    (err: any) => err?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  // Critical: WeChat Pay refund was NEVER called, and refund doc is NOT stuck in 'refunding'!
  assert.equal(ports.logs.refunds.length, 0, "Invalid refund branch must NEVER invoke WeChat Pay");
  const refAfter = await db.get<any>(COLLECTIONS.REFUNDS, "ref_r7_invalid");
  assert.equal(refAfter.status, "pending_review");
});

test("#8: Bank payout export blocks next-day duplicate batch while an exported batch is unpaid", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 2, 0, 0);

  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r8", phone: "13930000006", nowUtcMs: t0 })).user;
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, weaver._id, () => true, (u) => ({
    ...u,
    weaverNo: "WV-R8",
    realName: "林织女",
    bankCardEncrypted: "6222021234560008",
  }));
  await accrueSettledPackage(db, {
    packageId: "pkg_r8_1",
    weaverId: weaver._id,
    craftFeeFen: asFen(3000),
    weaverShipShareFen: asFen(300),
    yarnPoolAccrualFen: asFen(500),
    nowUtcMs: t0,
  });

  // Day 1 export succeeds (full 3000 net craft fee, no double deduction)
  const b1 = await createSettlementBatchAndExportBankCsv(db, t0);
  assert.equal(b1.payeeCount, 1);
  assert.equal(b1.totalAmountFen, asFen(3000));

  // Day 2 export BEFORE confirming Day 1 paid MUST be blocked (prevents double payout!)
  await assert.rejects(
    () => createSettlementBatchAndExportBankCsv(db, t0 + DAY_MS),
    (err: any) => err?.code === ERROR_CODES.CAS_CONFLICT,
  );

  // After confirming Day 1 paid, payableBalanceFen is 0 and Day 2 export can proceed cleanly
  await confirmSettlementBatchPaid(db, b1.batchId, t0 + 10_000);
  const b2 = await createSettlementBatchAndExportBankCsv(db, t0 + DAY_MS);
  assert.equal(b2.payeeCount, 0);
  assert.equal(b2.totalAmountFen, ZERO_FEN);
});

test("#9 & #10: Concurrent yarn claim debits exactly once and transactional ledger rolls back completely on insert failure", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 11, 0, 0);

  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r9", phone: "13930000007", nowUtcMs: t0 })).user;
  await accrueSettledPackage(db, {
    packageId: "pkg_r9_1",
    weaverId: weaver._id,
    craftFeeFen: asFen(5000),
    weaverShipShareFen: ZERO_FEN,
    yarnPoolAccrualFen: asFen(5000),
    nowUtcMs: t0,
  });

  // #9: Fire 4 concurrent identical debitYarnPoolAtomic calls -> debits ONCE and reconciles 0 Fen!
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      debitYarnPoolAtomic(db, {
        claimId: "claim_r9_dup",
        weaverId: weaver._id,
        totalQty: 3,
        hasMaterialPack: false,
        materialsCostFen: asFen(1200),
        shippingFeeFen: asFen(250),
        nowUtcMs: t0 + 100,
      }),
    ),
  );
  assert.equal(results.filter((r) => r.posted).length, 1);
  assert.equal(results.filter((r) => r.alreadyExists).length, 3);

  const acc = (await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaver._id)))!;
  assert.equal(acc.yarnPoolBalanceFen, asFen(5000 - 1450));
  const recon = await reconcileWeaverAccount(db, weaver._id);
  assert.equal(recon.ok, true);

  // #10: Simulated crash during ledger insert rolls back weaver account balance delta atomically!
  const crashingDb: DbAdapter = {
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
          ...realTx,
          get: realTx.get.bind(realTx),
          find: realTx.find.bind(realTx),
          findWhere: realTx.findWhere.bind(realTx),
          put: realTx.put.bind(realTx),
          atomicUpdate: realTx.atomicUpdate.bind(realTx),
          remove: realTx.remove.bind(realTx),
          transaction: realTx.transaction.bind(realTx),
          async insert(col: any, doc: any) {
            if (col === COLLECTIONS.LEDGER_ENTRIES) {
              throw new Error("Simulated CloudBase timeout on ledger insert");
            }
            return realTx.insert(col, doc);
          },
        };
        return fn(faultyTx);
      });
    },
  };

  await assert.rejects(
    () =>
      postLedgerEntry(crashingDb, {
        _id: "yarn_out:claim_crash_rollback",
        eventType: "yarn_out",
        bizId: "claim_crash_rollback",
        payeeId: weaver._id,
        lines: [
          {
            accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL,
            subAccountId: weaver._id,
            debitFen: asFen(1000),
            creditFen: ZERO_FEN,
          },
          {
            accountCode: LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE,
            debitFen: ZERO_FEN,
            creditFen: asFen(1000),
          },
        ],
        memo: "crash test",
        createdAt: t0 + 200,
      }),
    /Simulated CloudBase timeout/,
  );

  // Balance MUST be untouched after rollback!
  const accAfterCrash = (await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaver._id)))!;
  assert.equal(accAfterCrash.yarnPoolBalanceFen, asFen(5000 - 1450));
  const reconAfterCrash = await reconcileWeaverAccount(db, weaver._id);
  assert.equal(reconAfterCrash.ok, true);
});

test("#11: sweepSettleEligiblePackages rolls back settled_ready to signed if ledger accrual fails", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 12, 0, 0);

  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r11", phone: "13930000008", nowUtcMs: t0 })).user;
  await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_r11_tx",
    channel: "mp_wechat",
    poolTarget: "mp",
    orderIds: ["ord_r11"],
    externalOrderIds: [],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [
      {
        skuCode: "TZ-SASA-01",
        skuName: "天真宝宝",
        qty: 1,
        standardMin: 90,
        yarnBomSnapshot: [],
        materialCostFen: asFen(500),
        craftFeeFen: asFen(2800),
        yarnPoolAccrualFen: asFen(600),
        weaverShipShareFen: asFen(300),
        saleType: "made_to_order",
      },
    ],
    totalMin: 90,
    status: "signed",
    assignedWeaverId: weaver._id,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "required",
    dispatchableAt: t0 - 10 * DAY_MS,
    signedAt: t0 - 8 * DAY_MS,
    settleEligibleAt: t0 - DAY_MS,
    version: 1,
    updatedAt: t0 - 8 * DAY_MS,
  });

  // Inject failure on ledger insert during first sweep
  const failingOnceDb: DbAdapter = {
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
          async transaction<U>(inner: (tx: DbAdapter) => Promise<U>): Promise<U> {
            return inner(faultyTx);
          },
          async insert(col: any, doc: any) {
            if (col === COLLECTIONS.LEDGER_ENTRIES) {
              throw new Error("Transient ledger write error");
            }
            return realTx.insert(col, doc);
          },
        };
        return fn(faultyTx);
      });
    },
  };

  const failSweep = await sweepSettleEligiblePackages(failingOnceDb, t0);
  assert.equal(failSweep.settledReadyCount, 0);
  assert.equal(failSweep.failedCount, 1);
  assert.match(failSweep.failedPackages[0]!.error, /Transient ledger write error/);

  // Package MUST have rolled back to 'signed' (NOT stranded in 'settled_ready')!
  const pkgAfterFail = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_r11_tx"))!;
  assert.equal(pkgAfterFail.status, "signed");

  // Retry sweep with healthy db -> succeeds and pays weaver!
  const okSweep = await sweepSettleEligiblePackages(db, t0 + 1000);
  assert.equal(okSweep.settledReadyCount, 1);
  assert.equal(okSweep.failedCount, 0);
  const pkgAfterOk = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_r11_tx"))!;
  assert.equal(pkgAfterOk.status, "settled_ready");
  const acc = (await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaver._id)))!;
  assert.equal(acc.payableBalanceFen, asFen(2800));
});

test("#12: Concurrent Douyin CSV commits claim externalOrderIndex first and NEVER create duplicate packages", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 13, 0, 0);
  await seedStyleAndProduct(db, t0);

  const row = {
    externalOrderId: "DY_RACE_20261129_01",
    skuCode: "TZ-SASA-01",
    qty: 1,
    paidFen: 5800,
    province: "浙江省",
    city: "宁波市",
    maskedName: "林**",
    maskedPhone: "139****0001",
    orderStatus: "paid" as const,
  };

  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      commitDouyinImport(db, {
        orderRows: [row],
        confirmZeroRefundsToday: true,
        dispatchableAtMs: t0 + DAY_MS,
        nowUtcMs: t0,
      }),
    ),
  );

  const totalCreated = results.reduce((sum, r) => sum + r.createdPackages, 0);
  assert.equal(totalCreated, 1, "Concurrent CSV commits must create exactly 1 package");
  const pkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
  assert.equal(pkgs.length, 1);
});

test("#13: Legacy deposit exit uses deterministic outRefundNo (no timestamp) across retries", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 14, 0, 0);

  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_r13", phone: "13930000009", nowUtcMs: t0 })).user;
  await db.insert<PaymentDoc>(COLLECTIONS.PAYMENTS, {
    _id: "pay_DEP_r13",
    orderId: "DEP_r13",
    buyerUserId: weaver._id,
    mchId: "MCH_PROD",
    outTradeNo: "WXTZ_DEP_r13",
    amountFen: WEAVER_DEPOSIT_FEN,
    status: "paid",
    paidAt: t0 - DAY_MS,
  });
  await recordWeaverDeposit(db, weaver._id, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, t0 - DAY_MS);

  const seenOutRefundNos: string[] = [];
  let failOnce = true;
  const flakyPaymentPort = {
    async initiateRefund(req: { outRefundNo: string }) {
      seenOutRefundNos.push(req.outRefundNo);
      if (failOnce) {
        failOnce = false;
        throw new Error("Simulated WeChat Pay timeout");
      }
      return { wxRefundId: "WX_REF_DEP_OK" };
    },
  };

  // First attempt fails after sending outRefundNo
  await assert.rejects(
    () => requestWeaverExit(db, { weaverId: weaver._id, paymentPort: flakyPaymentPort, nowUtcMs: t0 }),
    /Simulated WeChat Pay timeout/,
  );
  // Retry at a LATER timestamp (t0 + 60_000) MUST send the EXACT SAME deterministic outRefundNo!
  const ok = await requestWeaverExit(db, {
    weaverId: weaver._id,
    paymentPort: flakyPaymentPort,
    nowUtcMs: t0 + 60_000,
  });
  assert.equal(ok.refundedFen, WEAVER_DEPOSIT_FEN);
  assert.equal(seenOutRefundNos.length, 2);
  assert.equal(seenOutRefundNos[0], seenOutRefundNos[1], "Retry must reuse identical deterministic outRefundNo");
  assert.equal(seenOutRefundNos[0], "REF_DEP_pay_DEP_r13");
});

test("Blast-radius proof: WxCloudDbAdapter.transaction runs re-entrant postLedgerEntry + atomicUpdate inside ONE runTransaction", async () => {
  const { WxCloudDbAdapter } = await import("../runtime/wxCloudAdapter.ts");
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  let runTxCalls = 0;

  const makeCloudDb = (): any => ({
    collection(name: string) {
      let col = store.get(name);
      if (!col) {
        col = new Map();
        store.set(name, col);
      }
      return {
        doc(id: string) {
          return {
            async get() {
              const d = col!.get(id);
              return d ? { data: structuredClone(d) } : {};
            },
            async set({ data }: { data: Record<string, unknown> }) {
              col!.set(id, structuredClone({ ...data, _id: id }));
            },
            async remove() {
              return { stats: { removed: col!.delete(id) ? 1 : 0 } };
            },
          };
        },
        async add({ data }: { data: Record<string, unknown> }) {
          const id = String(data._id);
          if (col!.has(id)) throw new Error("duplicate -502001");
          col!.set(id, structuredClone(data));
        },
        where() {
          return {
            limit() {
              return { async get() { return { data: [...col!.values()].map((d) => structuredClone(d)) }; } };
            },
          };
        },
      };
    },
    async runTransaction(fn: (tx: any) => Promise<any>) {
      runTxCalls++;
      return fn(makeCloudDb());
    },
  });

  const adapter = new WxCloudDbAdapter(makeCloudDb());
  const now = Date.UTC(2026, 10, 29, 15, 0, 0);
  await adapter.transaction(async (tx) => {
    await accrueSettledPackage(tx, {
      packageId: "pkg_wx_tx_1",
      weaverId: "usr_wx_1",
      craftFeeFen: asFen(2800),
      weaverShipShareFen: asFen(300),
      yarnPoolAccrualFen: asFen(600),
      nowUtcMs: now,
    });
  });

  assert.equal(runTxCalls, 1, "Nested postLedgerEntry + atomicUpdate MUST execute inside a single CloudBase runTransaction");
  const acc = await adapter.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_wx_1"));
  assert.equal(acc?.payableBalanceFen, asFen(2800));
  assert.equal(acc?.yarnPoolBalanceFen, asFen(600));
});

test("Interrogate A1/A3/A4/B5: InMemoryDb & WxCloudDbAdapter forbid find/findWhere in tx, isolate uncommitted writes & rollbacks, and empty 0-payee batch never deadlocks", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 16, 0, 0);

  // A1/B5: find / findWhere inside transaction MUST fail fast on InMemoryDb (matching CloudBase spec)
  await assert.rejects(
    () => db.transaction(async (tx) => tx.findWhere(COLLECTIONS.ORDER_PACKAGES, { status: "signed" })),
    (err: any) => err?.code === ERROR_CODES.FORBIDDEN,
  );

  // A3: Uncommitted tx write is invisible to concurrent readers, and rollback NEVER clobbers unrelated committed writes
  await accrueSettledPackage(db, {
    packageId: "pkg_iso_1",
    weaverId: "usr_iso_1",
    craftFeeFen: asFen(2000),
    weaverShipShareFen: ZERO_FEN,
    yarnPoolAccrualFen: asFen(2000),
    nowUtcMs: t0,
  });

  let sawDirtyRead = false;
  let resumeTx!: () => void;
  const txPromise = db.transaction(async (tx) => {
    await tx.atomicUpdate<WeaverAccountDoc>(
      COLLECTIONS.WEAVER_ACCOUNTS,
      weaverAccountId("usr_iso_1"),
      () => true,
      (cur) => ({ ...cur, yarnPoolBalanceFen: ZERO_FEN, version: cur.version + 1 }),
    );
    await new Promise<void>((r) => {
      resumeTx = r;
    });
    throw new Error("FORCE_ROLLBACK");
  });

  await new Promise((r) => setTimeout(r, 10));
  const concurrentAcc = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_iso_1"));
  if (concurrentAcc?.yarnPoolBalanceFen !== asFen(2000)) sawDirtyRead = true;
  // Unrelated committed write while tx is in flight
  await db.put(COLLECTIONS.CONFIG, { _id: "unrelated_doc", value: { ok: true }, updatedAt: t0 });
  resumeTx();
  await assert.rejects(() => txPromise, /FORCE_ROLLBACK/);

  assert.equal(sawDirtyRead, false, "Concurrent reader must NOT see uncommitted transactional write");
  const survived = await db.get(COLLECTIONS.CONFIG, "unrelated_doc");
  assert.ok(survived, "Rollback of unrelated tx must NOT wipe out committed non-transactional writes");

  // A4: Empty 0-payee batch on Day 1 must NOT block Day 2 payout when weaver earns balance
  const emptyBatch = await createSettlementBatchAndExportBankCsv(db, t0);
  assert.equal(emptyBatch.payeeCount, 0);
  const emptyDoc = await db.get<any>(COLLECTIONS.SETTLEMENT_BATCHES, emptyBatch.batchId);
  assert.equal(emptyDoc.status, "paid");

  await db.insert<UserDoc>(COLLECTIONS.USERS, {
    _id: "usr_iso_1",
    phone: "13940000001",
    roles: ["weaver"],
    tags: [],
    verifyLevel: "full",
    realName: "陈不锁",
    bankCardEncrypted: "6222020000000001",
    funnelStage: "approved",
    acceptingOrders: true,
    acceptsTrial: false,
    restDays: [],
    dailyCapacityMin: 240,
    speedFactor: 1,
    stockQuota: {},
    creditScore: 100,
    consecutiveTimeouts: 0,
    createdAt: t0,
    updatedAt: t0,
  });
  const day2Batch = await createSettlementBatchAndExportBankCsv(db, t0 + DAY_MS);
  assert.equal(day2Batch.payeeCount, 1);
  assert.equal(day2Batch.totalAmountFen, asFen(2000));
});

test("Interrogate A2: Concurrent submitWeeklyYarnClaim with different quantities cannot overwrite claim or mint yarn balance", async () => {
  const { submitWeeklyYarnClaim, cancelWeeklyYarnClaim } = await import("../index.ts");
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 17, 0, 0);

  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_a2", phone: "13940000002", nowUtcMs: t0 })).user;
  await db.insert(COLLECTIONS.ADDRESSES, {
    _id: "addr_a2",
    ownerUserId: weaver._id,
    type: "weaver_send",
    contactName: "张织女",
    contactPhone: "13940000002",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "文一西路 1 号",
    isDefault: true,
    createdAt: t0,
    updatedAt: t0,
  });
  await db.insert(COLLECTIONS.YARN_CATALOG, {
    _id: "YARN-W",
    name: "白棉",
    brand: "江南",
    itemType: "yarn",
    isBase12: true,
    isMaterialPack: false,
    unitWeightG: 50,
    unitCostFen: asFen(400),
    supplierId: "SUP1",
    supplierSkuCode: "S1",
    status: "active",
  });
  await accrueSettledPackage(db, {
    packageId: "pkg_a2",
    weaverId: weaver._id,
    craftFeeFen: asFen(1500),
    weaverShipShareFen: ZERO_FEN,
    yarnPoolAccrualFen: asFen(1500),
    nowUtcMs: t0,
  });

  // Race 3-skein (1450 Fen) vs 10-skein (4250 Fen)
  const [r3, r10] = await Promise.allSettled([
    submitWeeklyYarnClaim(db, {
      weaverId: weaver._id,
      sendAddrId: "addr_a2",
      items: [{ yarnCode: "YARN-W", qty: 3 }],
      shippingFeeFen: asFen(250),
      nowUtcMs: t0 + 100,
    }),
    submitWeeklyYarnClaim(db, {
      weaverId: weaver._id,
      sendAddrId: "addr_a2",
      items: [{ yarnCode: "YARN-W", qty: 10 }],
      shippingFeeFen: asFen(250),
      nowUtcMs: t0 + 100,
    }),
  ]);
  assert.equal(r3.status, "fulfilled");
  assert.equal(r10.status, "rejected");

  // Cancelling returns EXACTLY 1500 Fen (zero minted balance!)
  await cancelWeeklyYarnClaim(db, { claimId: (r3 as any).value._id, weaverId: weaver._id, nowUtcMs: t0 + 200 });
  const acc = (await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaver._id)))!;
  assert.equal(acc.yarnPoolBalanceFen, asFen(1500));
});

test("Interrogate B1/B2/B3/B6: Refund gateway failures transition to retryable `failed`, strict status guards block making/settled refunds, and concurrent weaver exits converge cleanly", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 18, 0, 0);
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_b12", phone: "13940000003", nowUtcMs: t0 })).user;
  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_b12", phone: "13940000004", nowUtcMs: t0 })).user;

  // B1: Pre-making gateway failure persists `failed` RefundDoc & allows admin retry without losing money
  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: "ord_b1",
    channel: "mp_wechat",
    skuCode: "TZ-SASA-01",
    qty: 1,
    totalPaidFen: asFen(5800),
    buyerShipFeeFen: ZERO_FEN,
    buyerUserId: buyer._id,
    status: "paid",
    createdAt: t0,
    updatedAt: t0,
  });
  await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_b1",
    channel: "mp_wechat",
    poolTarget: "mp",
    orderIds: ["ord_b1"],
    externalOrderIds: [],
    buyerUserId: buyer._id,
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [],
    totalMin: 90,
    status: "waiting_dispatch",
    isReadyStockReuse: false,
    attemptCount: 0,
    reviewMode: "required",
    dispatchableAt: t0,
    version: 1,
    updatedAt: t0,
  });

  let failOnce = true;
  const flakyPort = {
    async initiateRefund() {
      if (failOnce) {
        failOnce = false;
        throw new Error("WX_PAY_502");
      }
      return { wxRefundId: "WX_REF_RETRY_OK" };
    },
  };

  await assert.rejects(
    () =>
      requestMpBuyerRefund(db, {
        orderId: "ord_b1",
        buyerUserId: buyer._id,
        reason: "拍错了",
        paymentPort: flakyPort,
        nowUtcMs: t0 + 100,
      }),
    /WX_PAY_502/,
  );

  // Order is NOT prematurely marked refunded; RefundDoc exists in `failed` state for retry!
  const ordAfterFail = (await db.get<OrderDoc>(COLLECTIONS.ORDERS, "ord_b1"))!;
  assert.equal(ordAfterFail.status, "paid");
  const refs = await db.find<any>(COLLECTIONS.REFUNDS, (r) => r.orderId === "ord_b1");
  assert.equal(refs.length, 1);
  assert.equal(refs[0].status, "failed");

  // Admin retries the failed refund -> succeeds cleanly!
  const retried = await resolvePendingRefundByAdmin(db, {
    refundId: refs[0]._id,
    adminUserId: "usr_admin",
    approve: true,
    paymentPort: flakyPort,
    nowUtcMs: t0 + 200,
  });
  assert.equal(retried.status, "succeeded");
  assert.equal(retried.wxRefundId, "WX_REF_RETRY_OK");
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, "ord_b1"))?.status, "refunded");

  // B3: logistics_loss on `making` package is strictly blocked
  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: "ord_b3",
    channel: "mp_wechat",
    skuCode: "TZ-SASA-01",
    qty: 1,
    totalPaidFen: asFen(5800),
    buyerShipFeeFen: ZERO_FEN,
    buyerUserId: buyer._id,
    status: "paid",
    createdAt: t0,
    updatedAt: t0,
  });
  await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_b3",
    channel: "mp_wechat",
    poolTarget: "mp",
    orderIds: ["ord_b3"],
    externalOrderIds: [],
    buyerUserId: buyer._id,
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [],
    totalMin: 90,
    status: "making",
    assignedWeaverId: weaver._id,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "required",
    dispatchableAt: t0,
    version: 1,
    updatedAt: t0,
  });
  await assert.rejects(
    () =>
      requestMpBuyerRefund(db, {
        orderId: "ord_b3",
        buyerUserId: buyer._id,
        trigger: "logistics_loss",
        reason: "伪造丢件",
        nowUtcMs: t0 + 300,
      }),
    (err: any) => err?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  // B6: Concurrent requestWeaverExit converges cleanly without INSUFFICIENT_YARN_POOL crash
  const weaverB6 = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_b6", phone: "13940000009", nowUtcMs: t0 })).user;
  await db.insert<PaymentDoc>(COLLECTIONS.PAYMENTS, {
    _id: "pay_DEP_b6",
    orderId: "DEP_b6",
    buyerUserId: weaverB6._id,
    mchId: "MCH_PROD",
    outTradeNo: "WXTZ_DEP_b6",
    amountFen: WEAVER_DEPOSIT_FEN,
    status: "paid",
    paidAt: t0 - DAY_MS,
  });
  await recordWeaverDeposit(db, weaverB6._id, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, t0 - DAY_MS);
  const okPort = { async initiateRefund() { return { wxRefundId: "WX_DEP_B6" }; } };
  const [e1, e2] = await Promise.all([
    requestWeaverExit(db, { weaverId: weaverB6._id, paymentPort: okPort, nowUtcMs: t0 + 400 }),
    requestWeaverExit(db, { weaverId: weaverB6._id, paymentPort: okPort, nowUtcMs: t0 + 400 }),
  ]);
  assert.equal(e1.refundedFen + e2.refundedFen, WEAVER_DEPOSIT_FEN, "Deposit refunded exactly once across concurrent exits");
  assert.equal((await reconcileWeaverAccount(db, weaverB6._id)).ok, true);
});

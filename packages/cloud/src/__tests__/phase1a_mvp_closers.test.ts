import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  ZERO_FEN,
  asFen,
  type LedgerEntryDoc,
  type OrderPackageDoc,
  type RecruitFunnelDoc,
  type RefundDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  accrueSettledPackage,
  createMockExternalPorts,
  decryptBankCard,
  dispatchCloudAction,
  ledgerKeyCourierClaim,
  ledgerKeyReturnAdvance,
  ledgerKeyReturnResaleBalance,
  reconcileWeaverAccount,
  recruitFunnelId,
  signAdminJwt,
  weaverAccountId,
  type AuditLogDoc,
  type SettlementBatchDoc,
} from "../index.ts";

const JWT_SECRET = "wxtz-phase1a-jwt-secret-2026-min32chars";
const BANK_SECRET = "wxtz-phase1a-bank-aes256-key-2026-min32";

async function seedApprovedWeaver(
  db: InMemoryDb,
  ports: ReturnType<typeof createMockExternalPorts>,
  openid: string,
  phone: string,
  weaverNo: string,
  t0: number,
): Promise<string> {
  const loginRes = await dispatchCloudAction(
    {
      db,
      ports,
      app: "mp-weaver",
      openid,
      invocationSource: "mp_client",
      adminJwtSecret: JWT_SECRET,
      bankCryptoSecret: BANK_SECRET,
      nowUtcMs: t0,
    },
    "auth.login",
    { phoneCode: `wx_phone_${phone}` },
  );
  assert.equal(loginRes.ok, true);
  const userId = (loginRes as any).data.user._id as string;
  await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    userId,
    () => true,
    (u) => ({
      ...u,
      roles: ["weaver"],
      weaverNo,
      pool: "live",
      funnelStage: "approved",
      acceptingOrders: true,
      dailyCapacityMin: 240,
      idCardHash: "sha256_secret_idcard_hash",
      updatedAt: t0,
    }),
  );
  return userId;
}

test("Phase 1A #1: Weaver bank card AES-256-GCM binding, client dashboard sanitization, and decrypted payout CSV export", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 30, 5, 0, 0);
  const adminToken = signAdminJwt({ sub: "usr_admin_p1a", role: "admin", exp: t0 + 7 * DAY_MS }, JWT_SECRET);

  const weaverId = await seedApprovedWeaver(db, ports, "oid_w_bank_1", "13688881111", "WV-BANK-01", t0);

  // Reject malformed bank card & placeholder name
  const badCard = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_bank_1", adminJwtSecret: JWT_SECRET, bankCryptoSecret: BANK_SECRET, nowUtcMs: t0 },
    "weaver.saveBankCard",
    { realName: "林桂兰", bankName: "招商银行杭州支行", bankCardNo: "12345" },
  );
  assert.equal(badCard.ok, false);
  if (!badCard.ok) assert.equal(badCard.code, ERROR_CODES.VALIDATION_ERROR);

  const badName = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_bank_1", adminJwtSecret: JWT_SECRET, bankCryptoSecret: BANK_SECRET, nowUtcMs: t0 },
    "weaver.saveBankCard",
    { realName: "默认收款人", bankName: "招商银行", bankCardNo: "6214830012348821" },
  );
  assert.equal(badName.ok, false);

  // Valid bind stores AES-256-GCM ciphertext (`enc:v1:...`), NEVER plaintext
  const plainCard = "6214830012348821";
  const bindRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_bank_1", adminJwtSecret: JWT_SECRET, bankCryptoSecret: BANK_SECRET, nowUtcMs: t0 },
    "weaver.saveBankCard",
    { realName: "林桂兰", bankName: "招商银行杭州支行", bankCardNo: "6214 8300 1234 8821" },
  );
  assert.equal(bindRes.ok, true);
  const bound = (bindRes as any).data;
  assert.equal(bound.bankCardLast4, "8821");
  assert.equal(bound.bankCardMasked, "**** **** **** 8821");
  assert.equal(bound.verifyLevel, "payee");

  const storedUser = await db.get<UserDoc>(COLLECTIONS.USERS, weaverId);
  assert.ok(storedUser?.bankCardEncrypted?.startsWith("enc:v1:"));
  assert.equal(storedUser?.bankCardEncrypted?.includes(plainCard), false);
  assert.equal(decryptBankCard(storedUser!.bankCardEncrypted!, BANK_SECRET), plainCard);

  // Wrong key MUST fail closed
  assert.throws(
    () => decryptBankCard(storedUser!.bankCardEncrypted!, "wrong-secret-key-at-least-16-chars"),
    (err: any) => err?.code === ERROR_CODES.FORBIDDEN,
  );

  // weaver.dashboard MUST strip bankCardEncrypted & idCardHash
  const dashRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_bank_1", adminJwtSecret: JWT_SECRET, bankCryptoSecret: BANK_SECRET, nowUtcMs: t0 },
    "weaver.dashboard",
    {},
  );
  assert.equal(dashRes.ok, true);
  const clientUser = (dashRes as any).data.user;
  assert.equal(clientUser.bankCardEncrypted, undefined);
  assert.equal(clientUser.idCardHash, undefined);
  assert.equal(clientUser.hasBankCard, true);
  assert.equal(clientUser.bankCardMasked, "**** **** **** 8821");

  // Accrue ¥28.00 craft fee -> exportBankPayoutCsv decrypts real card into CSV, persists ONLY masked card in DB
  await accrueSettledPackage(db, {
    packageId: "pkg_bank_1",
    weaverId,
    craftFeeFen: asFen(2800),
    weaverShipShareFen: ZERO_FEN,
    yarnPoolAccrualFen: asFen(600),
    nowUtcMs: t0,
  });

  const csvRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: JWT_SECRET, bankCryptoSecret: BANK_SECRET, adminToken, nowUtcMs: t0 },
    "admin.exportBankPayoutCsv",
    {},
  );
  assert.equal(csvRes.ok, true);
  const csvData = (csvRes as any).data;
  assert.equal(csvData.payeeCount, 1);
  assert.equal(csvData.totalAmountFen, 2800);
  assert.ok(csvData.csvContent.includes(plainCard), "Bank CSV must contain decrypted card for corporate banking upload");
  assert.ok(csvData.csvContent.includes("林桂兰"));

  const batchDoc = await db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, csvData.batchId);
  assert.equal(batchDoc?.items[0]?.bankCard, "**** **** **** 8821", "DB settlement batch must store masked card only");
});

test("Phase 1A #2: Douyin 7-day return station two-stage payout (partial advance -> resale balance) reconciles 100% and never pollutes weaverStock", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 30, 6, 0, 0);
  const adminToken = signAdminJwt({ sub: "usr_admin_p1a", role: "admin", exp: t0 + 7 * DAY_MS }, JWT_SECRET);

  const weaverId = await seedApprovedWeaver(db, ports, "oid_w_ret_1", "13688882222", "WV-RET-01", t0);

  // Configure platform settlementPolicy: 40% advance on Douyin 7d return
  await dispatchCloudAction(
    { db, ports, adminJwtSecret: JWT_SECRET, adminToken, nowUtcMs: t0 },
    "admin.setConfig",
    { key: "settlementPolicy", value: { douyinReturnAdvanceBp: 4000 } },
  );

  await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_dy_ret_01",
    channel: "douyin_online",
    poolTarget: "live",
    orderIds: ["ord_dy_ret_01"],
    externalOrderIds: ["DY_RET_01"],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [
      {
        skuCode: "TZ-SASA-01",
        qty: 1,
        standardMin: 90,
        yarnBomSnapshot: [],
        craftFeeFen: asFen(2800),
        materialCostFen: asFen(500),
        yarnPoolAccrualFen: asFen(600),
        weaverShipShareFen: asFen(300),
        saleType: "made_to_order",
      },
    ],
    totalMin: 90,
    status: "signed",
    assignedWeaverId: weaverId,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "skip",
    dispatchableAt: t0 - 3 * DAY_MS,
    signedAt: t0 - DAY_MS,
    settleEligibleAt: t0 + 6 * DAY_MS,
    version: 5,
    updatedAt: t0 - DAY_MS,
  });

  // Stage 1: Returned to platform return station -> 40% of 2800 = 1120 Fen paid immediately, 1680 Fen held for resale
  const stg1 = await dispatchCloudAction(
    { db, ports, adminJwtSecret: JWT_SECRET, adminToken, nowUtcMs: t0 },
    "admin.recordDouyinReturnAtStation",
    { packageId: "pkg_dy_ret_01", reason: "抖店7天无理由退回杭州退货站" },
  );
  assert.equal(stg1.ok, true);
  const s1Data = (stg1 as any).data;
  assert.equal(s1Data.advanceFen, 1120);
  assert.equal(s1Data.remainingBalanceFen, 1680);
  assert.equal(s1Data.yarnAccrualFen, 600);
  assert.equal(s1Data.refund.returnStationStatus, "received_at_station");

  const pkgAfterRet = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_dy_ret_01");
  assert.equal(pkgAfterRet?.status, "returned");

  // Returned goods live at platform return station, NEVER weaverStock
  const stocks = await db.find<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, () => true);
  assert.equal(stocks.length, 0);

  const accAfterS1 = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaverId));
  assert.equal(accAfterS1?.payableBalanceFen, 1120);
  assert.equal(accAfterS1?.yarnPoolBalanceFen, 600);

  // Admin overview surfaces return station item
  const ov1 = await dispatchCloudAction(
    { db, ports, adminJwtSecret: JWT_SECRET, adminToken, nowUtcMs: t0 + 100 },
    "admin.overview",
    {},
  );
  assert.equal((ov1 as any).data.returnStationItems.length, 1);

  // Stage 2: Resold -> pays remaining 1680 Fen balance, bringing weaver total to full 2800 Fen
  const stg2 = await dispatchCloudAction(
    { db, ports, adminJwtSecret: JWT_SECRET, adminToken, nowUtcMs: t0 + 2 * DAY_MS },
    "admin.completeReturnStationResale",
    { refundId: s1Data.refund._id, resaleOrderId: "DY_RESALE_999", resalePriceFen: 5800 },
  );
  assert.equal(stg2.ok, true);
  assert.equal((stg2 as any).data.paidBalanceFen, 1680);
  assert.equal((stg2 as any).data.refund.returnStationStatus, "resold");

  // Duplicate resale MUST be rejected
  const dupResale = await dispatchCloudAction(
    { db, ports, adminJwtSecret: JWT_SECRET, adminToken, nowUtcMs: t0 + 2 * DAY_MS + 1000 },
    "admin.completeReturnStationResale",
    { refundId: s1Data.refund._id, resaleOrderId: "DY_RESALE_DUP" },
  );
  assert.equal(dupResale.ok, false);
  if (!dupResale.ok) assert.equal(dupResale.code, ERROR_CODES.INVALID_STATE_TRANSITION);

  const accAfterS2 = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaverId));
  assert.equal(accAfterS2?.payableBalanceFen, 2800);

  assert.ok(await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyReturnAdvance("pkg_dy_ret_01")));
  assert.ok(await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyReturnResaleBalance("pkg_dy_ret_01")));

  const recon = await reconcileWeaverAccount(db, weaverId);
  assert.equal(recon.ok, true);
});

test("Phase 1A #3: Courier loss pays weaver immediately and tracks courier claim recovery & write-off", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 30, 7, 0, 0);
  const adminToken = signAdminJwt({ sub: "usr_admin_p1a", role: "admin", exp: t0 + 7 * DAY_MS }, JWT_SECRET);

  const weaverId = await seedApprovedWeaver(db, ports, "oid_w_loss_1", "13688883333", "WV-LOSS-01", t0);

  for (const idx of [1, 2]) {
    await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      _id: `pkg_dy_loss_0${idx}`,
      channel: "douyin_online",
      poolTarget: "live",
      orderIds: [`ord_dy_loss_0${idx}`],
      externalOrderIds: [`DY_LOSS_0${idx}`],
      buyerProvince: "江苏省",
      buyerCity: "苏州市",
      itemsSnapshot: [
        {
          skuCode: "TZ-SASA-01",
          qty: 1,
          standardMin: 90,
          yarnBomSnapshot: [],
          craftFeeFen: asFen(2800),
          materialCostFen: asFen(500),
          yarnPoolAccrualFen: asFen(600),
          weaverShipShareFen: asFen(300),
          saleType: "made_to_order",
        },
      ],
      totalMin: 90,
      status: "shipped",
      assignedWeaverId: weaverId,
      isReadyStockReuse: false,
      attemptCount: 1,
      reviewMode: "skip",
      dispatchableAt: t0 - 2 * DAY_MS,
      shippedAt: t0 - DAY_MS,
      version: 4,
      updatedAt: t0 - DAY_MS,
    });
  }

  // Case A: Courier loss -> weaver paid 2800 immediately -> courier pays 4500 claim recovery
  const loss1 = await dispatchCloudAction(
    { db, ports, adminJwtSecret: JWT_SECRET, adminToken, nowUtcMs: t0 },
    "admin.recordPackageLogisticsLoss",
    { packageId: "pkg_dy_loss_01", buyerRefundFen: 5800 },
  );
  assert.equal(loss1.ok, true);
  const ref1 = (loss1 as any).data as RefundDoc;
  assert.equal(ref1.courierClaimStatus, "pending");

  const accAfterLoss1 = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaverId));
  assert.equal(accAfterLoss1?.payableBalanceFen, 2800);
  assert.equal(accAfterLoss1?.yarnPoolBalanceFen, 600);

  const claim1 = await dispatchCloudAction(
    { db, ports, adminJwtSecret: JWT_SECRET, adminToken, nowUtcMs: t0 + DAY_MS },
    "admin.recordCourierClaimRecovery",
    { refundId: ref1._id, claimedFen: 4500, claimRefNo: "ZT_CLAIM_20261130" },
  );
  assert.equal(claim1.ok, true);
  assert.equal((claim1 as any).data.courierClaimStatus, "claimed");
  assert.equal((claim1 as any).data.courierClaimedFen, 4500);

  const claimLedger = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyCourierClaim(ref1._id));
  assert.ok(claimLedger);
  assert.equal(claimLedger.lines[0]?.accountCode, LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH);
  assert.equal(claimLedger.lines[0]?.debitFen, 4500);
  assert.equal(claimLedger.lines[1]?.accountCode, LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP);
  assert.equal(claimLedger.lines[1]?.creditFen, 4500);

  // Duplicate claim MUST be blocked
  const dupClaim = await dispatchCloudAction(
    { db, ports, adminJwtSecret: JWT_SECRET, adminToken, nowUtcMs: t0 + DAY_MS + 1000 },
    "admin.recordCourierClaimRecovery",
    { refundId: ref1._id, claimedFen: 4500, claimRefNo: "ZT_CLAIM_DUP" },
  );
  assert.equal(dupClaim.ok, false);
  if (!dupClaim.ok) assert.equal(dupClaim.code, ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY);

  // Case B: Unrecoverable claim written off cleanly
  const loss2 = await dispatchCloudAction(
    { db, ports, adminJwtSecret: JWT_SECRET, adminToken, nowUtcMs: t0 + 100 },
    "admin.recordPackageLogisticsLoss",
    { packageId: "pkg_dy_loss_02", buyerRefundFen: 5800 },
  );
  const ref2 = (loss2 as any).data as RefundDoc;
  const wo = await dispatchCloudAction(
    { db, ports, adminJwtSecret: JWT_SECRET, adminToken, nowUtcMs: t0 + 2 * DAY_MS },
    "admin.recordCourierClaimRecovery",
    { refundId: ref2._id, writeOff: true },
  );
  assert.equal(wo.ok, true);
  assert.equal((wo as any).data.courierClaimStatus, "written_off");

  const recon = await reconcileWeaverAccount(db, weaverId);
  assert.equal(recon.ok, true);
});

test("Phase 1A #4: Contract approval queues platform starter kit -> admin ships -> weaver confirms receipt with full audit trail", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 30, 8, 0, 0);
  const adminToken = signAdminJwt({ sub: "usr_admin_p1a", role: "admin", exp: t0 + 7 * DAY_MS }, JWT_SECRET);

  const loginRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_kit_1", invocationSource: "mp_client", adminJwtSecret: JWT_SECRET, nowUtcMs: t0 },
    "auth.login",
    { phoneCode: "wx_phone_13688884444" },
  );
  const userId = (loginRes as any).data.user._id as string;

  await db.insert<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, {
    _id: recruitFunnelId(userId),
    userId,
    stage: "pending_contract",
    silentPool: "priority",
    regionCheckPassed: true,
    ageConfirmed: true,
    quizAttempts: 1,
    portfolioAttempts: 1,
    trialAttempts: 1,
    sampleAttempts: 1,
    sampleInspectResult: "pass",
    depositStatus: "abolished",
    version: 3,
    updatedAt: t0,
  });

  // 1. Weaver signs zero-deposit contract -> starterKitStatus automatically set to pending_pack
  const signRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_kit_1", adminJwtSecret: JWT_SECRET, nowUtcMs: t0 + 100 },
    "weaver.signContract",
    { contractVersion: "v2026.11" },
  );
  assert.equal(signRes.ok, true);

  const ovBefore = await dispatchCloudAction(
    { db, ports, adminJwtSecret: JWT_SECRET, adminToken, nowUtcMs: t0 + 200 },
    "admin.overview",
    {},
  );
  assert.equal((ovBefore as any).data.pendingStarterKits.length, 1);
  assert.equal((ovBefore as any).data.pendingStarterKits[0].userId, userId);

  // 2. Admin ships platform starter kit (yarn + QR bags + seals) with tracking no & cost
  const shipRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: JWT_SECRET, adminToken, nowUtcMs: t0 + 300 },
    "admin.shipStarterKit",
    { userId, trackingNo: "ZT_KIT_888999", carrier: "zhongtong", costFen: 2650 },
  );
  assert.equal(shipRes.ok, true);
  assert.equal((shipRes as any).data.starterKitStatus, "shipped");
  assert.equal((shipRes as any).data.starterKitCostFen, 2650);

  // 3. Weaver dashboard displays starter kit tracking number
  const dash1 = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_kit_1", adminJwtSecret: JWT_SECRET, nowUtcMs: t0 + 400 },
    "weaver.dashboard",
    {},
  );
  assert.equal((dash1 as any).data.starterKit.status, "shipped");
  assert.equal((dash1 as any).data.starterKit.trackingNo, "ZT_KIT_888999");

  // 4. Weaver confirms receipt -> received, duplicate blocked
  const recvRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_kit_1", adminJwtSecret: JWT_SECRET, nowUtcMs: t0 + 500 },
    "weaver.confirmStarterKitReceived",
    {},
  );
  assert.equal(recvRes.ok, true);
  assert.equal((recvRes as any).data.starterKitStatus, "received");

  const dupRecv = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_kit_1", adminJwtSecret: JWT_SECRET, nowUtcMs: t0 + 600 },
    "weaver.confirmStarterKitReceived",
    {},
  );
  assert.equal(dupRecv.ok, false);
  if (!dupRecv.ok) assert.equal(dupRecv.code, ERROR_CODES.INVALID_STATE_TRANSITION);

  const audits = await db.find<AuditLogDoc>(COLLECTIONS.AUDIT_LOG, (a) => a.action === "shipStarterKit");
  assert.equal(audits.length, 1);
});

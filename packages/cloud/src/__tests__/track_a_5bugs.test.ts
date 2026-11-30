import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  HOUR_MS,
  LEDGER_ACCOUNT_CODES,
  ZERO_FEN,
  asFen,
  type AddressDoc,
  type BagStickerDoc,
  type LedgerEntryDoc,
  type OrderPackageDoc,
  type PhotoReviewDoc,
  type UserDoc,
  type YarnCatalogDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  accrueSettledPackage,
  bagStickerId,
  cancelWeeklyYarnClaim,
  createCloudMainHandler,
  createMockExternalPorts,
  reconcileWeaverAccount,
  submitFinishedWork,
  submitWeeklyYarnClaim,
  updateWeaverSpeedFactorOnShipped,
} from "../index.ts";

const TEST_SECRET = "track-a-5bugs-jwt-secret-2026-min32";

function makeWeaver(id: string, dailyCapacityMin: number, now: number): UserDoc {
  return {
    _id: id,
    weaverOpenid: `oid_${id}`,
    phone: "13800009999",
    roles: ["weaver"],
    tags: [],
    verifyLevel: "payee",
    funnelStage: "approved",
    shippingMode: "auto_pickup",
    pool: "mp",
    acceptingOrders: true,
    acceptsTrial: false,
    restDays: [],
    dailyCapacityMin,
    speedFactor: 1.0,
    stockQuota: {},
    creditScore: 130,
    consecutiveTimeouts: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function makeMakingPackage(
  id: string,
  weaverId: string,
  opts: { reviewMode?: "required" | "skip"; totalMin?: number; acceptedAt: number; now: number },
): OrderPackageDoc {
  return {
    _id: id,
    channel: "mp_wechat",
    poolTarget: "mp",
    orderIds: [`ord_${id}`],
    externalOrderIds: [],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [
      {
        skuCode: "TZ-SASA-01",
        qty: 1,
        standardMin: opts.totalMin ?? 120,
        yarnBomSnapshot: [{ yarnCode: "YARN-W", consumedG: 40 }],
        materialCostFen: asFen(400),
        craftFeeFen: asFen(6500),
        yarnPoolAccrualFen: asFen(510),
        weaverShipShareFen: asFen(300),
        saleType: "made_to_order",
      },
    ],
    totalMin: opts.totalMin ?? 120,
    status: "making",
    assignedWeaverId: weaverId,
    queueSeq: 1,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: opts.reviewMode ?? "skip",
    dispatchableAt: opts.acceptedAt - 1000,
    acceptedAt: opts.acceptedAt,
    version: 1,
    updatedAt: opts.now,
  };
}

test("Bug 1: accrueSettledPackage pays 100% net craftFeeFen without double-deducting weaverShipShareFen", async () => {
  const db = new InMemoryDb();
  const now = Date.UTC(2026, 10, 30, 4, 0, 0);

  await accrueSettledPackage(db, {
    packageId: "pkg_b1",
    weaverId: "usr_w_b1",
    craftFeeFen: asFen(6500),
    weaverShipShareFen: asFen(300),
    yarnPoolAccrualFen: asFen(510),
    nowUtcMs: now,
  });

  const rec = await reconcileWeaverAccount(db, "usr_w_b1");
  assert.equal(rec.ok, true);
  assert.equal(rec.computed.payableBalanceFen, 6500);
  assert.equal(rec.computed.yarnPoolBalanceFen, 510);

  const entry = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, "accrue:pkg_b1");
  assert.ok(entry);
  const shipCredit = entry.lines.find(
    (l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM && l.creditFen > 0,
  );
  assert.equal(shipCredit, undefined, "Settlement must not double-credit EXP_SHIPPING_PLATFORM from craftFeeFen");
});

test("Bug 2: reviewMode='skip' archives PhotoReviewDoc with imageHashes and blocks duplicate photo reuse on next skip package", async () => {
  const db = new InMemoryDb();
  const now = Date.UTC(2026, 10, 30, 4, 0, 0);
  const weaverId = "usr_w_b2";
  await db.insert<UserDoc>(COLLECTIONS.USERS, makeWeaver(weaverId, 180, now));
  await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, {
    _id: bagStickerId("BAG-B2-1"),
    code: "BAG-B2-1",
    weaverId,
    batchId: "B2",
    status: "unused",
    version: 1,
  });
  await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, {
    _id: bagStickerId("BAG-B2-2"),
    code: "BAG-B2-2",
    weaverId,
    batchId: "B2",
    status: "unused",
    version: 1,
  });

  await db.insert<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    makeMakingPackage("pkg_b2_1", weaverId, { reviewMode: "skip", acceptedAt: now - HOUR_MS, now }),
  );
  await db.insert<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    makeMakingPackage("pkg_b2_2", weaverId, { reviewMode: "skip", acceptedAt: now - HOUR_MS, now }),
  );

  // First veteran skip package succeeds and archives both photos + imageHashes
  const first = await submitFinishedWork(db, {
    packageId: "pkg_b2_1",
    weaverId,
    photoSlots: { frontOnScaleCard: "cloud://front_1", sidePlumpness: "cloud://side_1" },
    imageHashes: ["phash_front_unique_1", "phash_side_unique_1"],
    bagStickerCode: "BAG-B2-1",
    sealedPhotoFileId: "cloud://seal_1",
    nowUtcMs: now,
  });
  assert.equal(first.nextStatus, "ready_to_ship");
  assert.ok(first.reviewId);

  const archived = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, first.reviewId!);
  assert.ok(archived);
  assert.equal(archived.status, "archived_skip");
  assert.deepEqual(archived.imageHashes, ["phash_front_unique_1", "phash_side_unique_1"]);
  assert.deepEqual(archived.photoFileIds, ["cloud://front_1", "cloud://side_1"]);

  // Second veteran skip package reusing the exact same photo hash MUST be intercepted and escalated to needs_admin!
  const second = await submitFinishedWork(db, {
    packageId: "pkg_b2_2",
    weaverId,
    photoSlots: { frontOnScaleCard: "cloud://front_1_copy", sidePlumpness: "cloud://side_2" },
    imageHashes: ["phash_front_unique_1", "phash_side_unique_2"],
    bagStickerCode: "BAG-B2-2",
    sealedPhotoFileId: "cloud://seal_2",
    nowUtcMs: now + 1000,
  });
  assert.equal(second.nextStatus, "photo_review");
  assert.ok(second.reviewId);
  const flagged = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, second.reviewId!);
  assert.ok(flagged);
  assert.equal(flagged.duplicateFlag, true);
  assert.equal(flagged.status, "needs_admin");
});

test("Bug 3: Yarn claim credits LIAB_SUPPLIER_PAYABLE strictly with real supplier bill (materials + shipping) in both surplus and deficit variance cases, and cancel nets to 0", async () => {
  const db = new InMemoryDb();
  const now = Date.UTC(2026, 10, 30, 4, 0, 0);
  const weaverA = "usr_w_b3a";
  const weaverB = "usr_w_b3b";

  await db.insert<UserDoc>(COLLECTIONS.USERS, makeWeaver(weaverA, 180, now));
  await db.insert<UserDoc>(COLLECTIONS.USERS, makeWeaver(weaverB, 180, now));
  await db.insert<AddressDoc>(COLLECTIONS.ADDRESSES, {
    _id: "addr_b3a",
    ownerUserId: weaverA,
    type: "weaver_send",
    contactName: "甲织女",
    contactPhone: "13800003331",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "文三路1号",
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert<AddressDoc>(COLLECTIONS.ADDRESSES, {
    _id: "addr_b3b",
    ownerUserId: weaverB,
    type: "weaver_send",
    contactName: "乙织女",
    contactPhone: "13800003332",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "文三路2号",
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, {
    _id: "YARN-CHEAP",
    name: "奶白",
    brand: "江南线厂",
    itemType: "yarn",
    isBase12: true,
    isMaterialPack: false,
    unitWeightG: 50,
    unitCostFen: asFen(400), // ¥4.00/skein
    supplierId: "SUP-JZH",
    supplierSkuCode: "JZH-01",
    status: "active",
  });
  await db.insert<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, {
    _id: "YARN-PRICY",
    name: "红棕",
    brand: "江南线厂",
    itemType: "yarn",
    isBase12: true,
    isMaterialPack: false,
    unitWeightG: 50,
    unitCostFen: asFen(500), // ¥5.00/skein
    supplierId: "SUP-JZH",
    supplierSkuCode: "JZH-02",
    status: "active",
  });

  // Case A (Surplus variance): 10 skeins @ 400 + 250 real shipping = 4250 real supplier bill, while pool debits 10 * 510 = 5100
  await accrueSettledPackage(db, {
    packageId: "pkg_b3a",
    weaverId: weaverA,
    craftFeeFen: asFen(5000),
    yarnPoolAccrualFen: asFen(5100),
    nowUtcMs: now,
  });
  const claimA = await submitWeeklyYarnClaim(db, {
    weaverId: weaverA,
    sendAddrId: "addr_b3a",
    items: [{ yarnCode: "YARN-CHEAP", qty: 10 }],
    shippingFeeFen: asFen(250),
    skeinRedeemUnitFen: asFen(510),
    nowUtcMs: now + 1000,
  });
  assert.equal(claimA.materialsCostFen, 4000);
  assert.equal(claimA.shippingFeeFen, 250, "Real shippingFeeFen must not be inflated to 1100");
  assert.equal(claimA.poolDebitFen, 5100);

  const entriesA = await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === claimA._id);
  assert.equal(entriesA.length, 1);
  const supLineA = entriesA[0]!.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE);
  const varLineA = entriesA[0]!.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST);
  assert.equal(supLineA?.creditFen, 4250, "LIAB_SUPPLIER_PAYABLE must equal exact 4000 + 250 = 4250");
  assert.equal(varLineA?.creditFen, 850, "Variance 5100 - 4250 = 850 must offset EXP_MATERIAL_COST");
  assert.equal((await reconcileWeaverAccount(db, weaverA)).computed.yarnPoolBalanceFen, 0);

  // Cancelling Claim A nets LIAB_SUPPLIER_PAYABLE and EXP_MATERIAL_COST variance cleanly back to 0 and restores 5100 pool
  await cancelWeeklyYarnClaim(db, { claimId: claimA._id, weaverId: weaverA, nowUtcMs: now + 2000 });
  const recA = await reconcileWeaverAccount(db, weaverA);
  assert.equal(recA.ok, true);
  assert.equal(recA.computed.yarnPoolBalanceFen, 5100);

  const allEntriesA = await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === claimA._id);
  let netSupplierA = 0;
  let netMatVarA = 0;
  for (const e of allEntriesA) {
    for (const l of e.lines) {
      if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE) netSupplierA += l.creditFen - l.debitFen;
      if (l.accountCode === LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST) netMatVarA += l.debitFen - l.creditFen;
    }
  }
  assert.equal(netSupplierA, 0);
  assert.equal(netMatVarA, 0);

  // Case B (Deficit variance): 3 skeins @ 500 + 250 = 1750 real supplier bill, weaver has 1530 (3 redeemable skeins @ 510)
  await accrueSettledPackage(db, {
    packageId: "pkg_b3b",
    weaverId: weaverB,
    craftFeeFen: asFen(5000),
    yarnPoolAccrualFen: asFen(1530),
    nowUtcMs: now,
  });
  const claimB = await submitWeeklyYarnClaim(db, {
    weaverId: weaverB,
    sendAddrId: "addr_b3b",
    items: [{ yarnCode: "YARN-PRICY", qty: 3 }],
    shippingFeeFen: asFen(250),
    skeinRedeemUnitFen: asFen(510),
    nowUtcMs: now + 1000,
  });
  assert.equal(claimB.shippingFeeFen, 250);
  assert.equal(claimB.poolDebitFen, 1530);
  const entryB = (await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === claimB._id))[0]!;
  assert.equal(entryB.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE)?.creditFen, 1750);
  assert.equal(entryB.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST)?.debitFen, 220);
  const recB = await reconcileWeaverAccount(db, weaverB);
  assert.equal(recB.ok, true);
  assert.equal(recB.computed.yarnPoolBalanceFen, 0);
});

test("Bug 4: updateWeaverSpeedFactorOnShipped normalizes wall-clock delivery by dailyCapacityMin instead of crushing on-time weavers to 0.6", async () => {
  const db = new InMemoryDb();
  const tAccept = Date.UTC(2026, 10, 30, 1, 0, 0);
  const weaverId = "usr_w_b4";
  // 120 min/day capacity; 120-min doll => expected wall-clock window is exactly 24 hours (1 day)
  await db.insert<UserDoc>(COLLECTIONS.USERS, makeWeaver(weaverId, 120, tAccept));

  const pkgOnTime = makeMakingPackage("pkg_b4_ontime", weaverId, {
    totalMin: 120,
    acceptedAt: tAccept,
    now: tAccept,
  });
  const afterOnTime = await updateWeaverSpeedFactorOnShipped(db, pkgOnTime, tAccept + 24 * HOUR_MS);
  assert.equal(afterOnTime, 1.0, "On-time 24h delivery for 1-day workload must keep speedFactor at 1.0");

  // Fast delivery: 12h for 1-day workload -> sample clamped at 1.3 -> 1.0*0.9 + 1.3*0.1 = 1.03
  const afterFast = await updateWeaverSpeedFactorOnShipped(db, pkgOnTime, tAccept + 12 * HOUR_MS);
  assert.equal(afterFast, 1.03);

  // Slow delivery: 48h (2x expected) -> sample clamped at 0.6 -> 1.03*0.9 + 0.6*0.1 = 0.987
  const afterSlow = await updateWeaverSpeedFactorOnShipped(db, pkgOnTime, tAccept + 48 * HOUR_MS);
  assert.equal(afterSlow, 0.987);
});

test("Bug 5: Production mp_client auth.login rejects raw plaintext phone and requires server-verified WeChat phoneCode exchange", async () => {
  const mem = new InMemoryDb();
  const ports = createMockExternalPorts();
  let wxCtx: { OPENID?: string; UNIONID?: string; APPID?: string } = {
    OPENID: "oid_b5_user",
    UNIONID: "uid_b5_user",
    APPID: "wx_weaver_app",
  };

  // Thin CloudBase SDK shim backed by InMemoryDb
  const dbShim: any = {
    command: { inc: (v: number) => ({ __inc: v }), gte: (v: number) => ({ __gte: v }) },
    collection(name: string) {
      return {
        doc: (id: string) => ({
          get: async () => {
            const doc = await mem.get(name as any, id);
            return { data: doc ?? undefined };
          },
          set: async ({ data }: any) => {
            await mem.put(name as any, { _id: id, ...data });
          },
        }),
        add: async ({ data }: any) => {
          await mem.insert(name as any, data);
        },
        where: (q: Record<string, any>) => ({
          limit: () => ({
            skip: () => ({
              get: async () => ({ data: await mem.findWhere(name as any, q) }),
            }),
            get: async () => ({ data: await mem.findWhere(name as any, q) }),
          }),
          get: async () => ({ data: await mem.findWhere(name as any, q) }),
        }),
      };
    },
  };

  const main = createCloudMainHandler({
    wxCloud: {
      DYNAMIC_CURRENT_ENV: "mock",
      init() {},
      database: () => dbShim,
      getWXContext: () => wxCtx,
    },
    ports,
    adminJwtSecret: TEST_SECRET,
    appByAppId: { wx_weaver_app: "mp-weaver", wx_buyer_app: "mp-buyer" },
  });

  // 1. Raw plaintext phone MUST be rejected in production mp_client
  const plainRes = await main({ action: "auth.login", payload: { phone: "13900005555" } });
  assert.equal(plainRes.ok, false);
  if (!plainRes.ok) assert.equal(plainRes.code, "FORBIDDEN");

  // 2. Invalid phoneCode MUST be rejected fail-closed
  const badCodeRes = await main({ action: "auth.login", payload: { phoneCode: "tampered_invalid_code" } });
  assert.equal(badCodeRes.ok, false);
  if (!badCodeRes.ok) assert.equal(badCodeRes.code, "FORBIDDEN");

  // 3. Valid WeChat phoneCode exchanges via ports.identity and creates unified internal usr_<id>
  const okRes = await main({ action: "auth.login", payload: { phoneCode: "wx_phone_13900005555" } });
  assert.equal(okRes.ok, true);
  assert.equal(ports.logs.phoneResolves.length, 2); // badCode attempt + valid attempt
  assert.equal((okRes as any).data.user.phone, "13900005555");
  assert.match((okRes as any).data.user._id, /^usr_/);

  // 4. Subsequent login with already-bound openid succeeds without needing phoneCode again
  const relogin = await main({ action: "auth.login", payload: {} });
  assert.equal(relogin.ok, true);
  assert.equal((relogin as any).data.user._id, (okRes as any).data.user._id);
});

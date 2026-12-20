import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  AppError,
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  ZERO_FEN,
  asAddressId,
  asBagStickerId,
  asDispatchOfferId,
  asFen,
  asLedgerEntryId,
  asOrderId,
  asPackageId,
  asTicketId,
  asUserId,
  asWeaverAccountId,
  asWeaverStockId,
  asYarnClaimId,
  asYarnCode,
  type BagStickerDoc,
  type DispatchOfferDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type TicketDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
  type YarnClaimDoc, asBagStickerBatchId, asSkuCode,
} from "@wxtz/shared";
import {
  InMemoryDb,
  WxCloudDbAdapter,
  bagStickerId,
  releaseStockReservationForOrderOrPackage,
  weaverStockId,
  type WxCloudCollection,
  type WxCloudDatabase,
} from "../index.ts";
import { reopenAlertTicketDoc, reopenCancelledYarnClaimTx } from "../kit/transition.ts";
import { validateCloudActionPayload } from "../runtime/payloadValidator.ts";
import { T0, mkOrder, mkPkg, mkWeaver } from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const TSC_BIN = path.join(ROOT, "node_modules/typescript/bin/tsc");

function createRawWxDatabase(): {
  rawDb: WxCloudDatabase;
  seedRaw: (col: string, id: string, doc: Record<string, unknown>) => void;
} {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const colMap = (name: string): Map<string, Record<string, unknown>> => {
    let m = store.get(name);
    if (!m) {
      m = new Map();
      store.set(name, m);
    }
    return m;
  };
  const makeCol = (name: string): WxCloudCollection => ({
    doc: (id: string) => ({
      get: async () => {
        const found = colMap(name).get(id);
        return found ? { data: structuredClone(found) } : {};
      },
      set: async ({ data }) => {
        colMap(name).set(id, structuredClone(data));
        return {};
      },
      remove: async () => ({
        stats: { removed: colMap(name).delete(id) ? 1 : 0 },
      }),
    }),
    add: async ({ data }) => {
      const id = String(data._id ?? "");
      if (colMap(name).has(id)) {
        throw new Error("errCode: -502001 duplicate key error");
      }
      const copy = structuredClone(data);
      delete copy._id;
      colMap(name).set(id, copy);
      return {};
    },
    where: (query: Record<string, unknown>) => {
      const buildQuery = (offset: number) => ({
        skip: (s: number) => buildQuery(s),
        limit: (n: number) => ({
          get: async () => {
            const rows = [...colMap(name).entries()]
              .filter(([id, doc]) => {
                const full: Record<string, unknown> = { ...doc, _id: id };
                return Object.entries(query).every(([k, v]) => full[k] === v);
              })
              .slice(offset, offset + n)
              .map(([id, doc]) => ({ ...structuredClone(doc), _id: id }));
            return { data: rows };
          },
        }),
      });
      return buildQuery(0);
    },
  });
  const rawDb: WxCloudDatabase = {
    collection: (name: string) => makeCol(name),
    runTransaction: async <T>(fn: (tx: WxCloudDatabase) => Promise<T>): Promise<T> => fn(rawDb),
  };
  return {
    rawDb,
    seedRaw: (col, id, doc) => {
      const copy = structuredClone(doc);
      delete copy._id;
      colMap(col).set(id, copy);
    },
  };
}

function makeStockItem() {
  return { sourceType: "cancelled_order" as const, createdAt: T0 };
}

test("T17a.1 (R2-01 Law 2 & Law 5): InMemoryDb({ enforceWorldInvariants: true }) rejects cross-stock double reservation, r.qty > ord.qty, fulfilled reservation leaks, non-canonical/duplicate WeaverStockDocs, illegal pending/accepted offers, and bound BagStickerDoc missing boundPackageId", async () => {
  const sku = "TZ-SASA-01";
  const w1 = mkWeaver("usr_t17a_w1");
  const w2 = mkWeaver("usr_t17a_w2");

  const dbCrossDup = new InMemoryDb({ enforceWorldInvariants: true });
  const ordCross = mkOrder("ord_t17a_cross", {
    skuCode: sku,
    qty: 1,
    status: "paid",
    reservedStockDocId: weaverStockId(w1._id, sku),
  });
  const stk1Cross: WeaverStockDoc = {
    _id: weaverStockId(w1._id, sku),
    weaverId: w1._id,
    skuCode: asSkuCode(sku),
    availableQty: 0,
    reservedQty: 1,
    reservations: [{ orderId: ordCross._id, qty: 1, expireAt: T0 + DAY_MS, paid: true }],
    items: [makeStockItem()],
    oldestCreatedAt: T0,
    version: 1,
    updatedAt: T0,
  };
  const stk2Cross: WeaverStockDoc = {
    _id: weaverStockId(w2._id, sku),
    weaverId: w2._id,
    skuCode: asSkuCode(sku),
    availableQty: 0,
    reservedQty: 1,
    reservations: [{ orderId: ordCross._id, qty: 1, expireAt: T0 + DAY_MS, paid: true }],
    items: [makeStockItem()],
    oldestCreatedAt: T0,
    version: 1,
    updatedAt: T0,
  };
  await assert.rejects(
    () =>
      dbCrossDup.seedBatch(async () => {
        await dbCrossDup.insert(COLLECTIONS.WEAVER_STOCK, stk1Cross);
        await dbCrossDup.insert(COLLECTIONS.WEAVER_STOCK, stk2Cross);
        await dbCrossDup.insert(COLLECTIONS.ORDERS, ordCross);
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "Law 2 must reject cross-stock double reservation of the same OrderId",
  );

  const dbQtyOver = new InMemoryDb({ enforceWorldInvariants: true });
  const ordQty1 = mkOrder("ord_t17a_qty1", {
    skuCode: sku,
    qty: 1,
    status: "paid",
    reservedStockDocId: weaverStockId(w1._id, sku),
  });
  const stkQty3: WeaverStockDoc = {
    _id: weaverStockId(w1._id, sku),
    weaverId: w1._id,
    skuCode: asSkuCode(sku),
    availableQty: 0,
    reservedQty: 3,
    reservations: [{ orderId: ordQty1._id, qty: 3, expireAt: T0 + DAY_MS, paid: true }],
    items: [makeStockItem(), makeStockItem(), makeStockItem()],
    oldestCreatedAt: T0,
    version: 1,
    updatedAt: T0,
  };
  await assert.rejects(
    () =>
      dbQtyOver.seedBatch(async () => {
        await dbQtyOver.insert(COLLECTIONS.WEAVER_STOCK, stkQty3);
        await dbQtyOver.insert(COLLECTIONS.ORDERS, ordQty1);
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "Law 2 must reject reservation r.qty > ord.qty",
  );

  const dbFulfilledLeak = new InMemoryDb({ enforceWorldInvariants: true });
  const ordFulfilled = mkOrder("ord_t17a_fulfilled", {
    skuCode: sku,
    qty: 1,
    status: "fulfilled",
  });
  const stkFulfilledLeak: WeaverStockDoc = {
    _id: weaverStockId(w1._id, sku),
    weaverId: w1._id,
    skuCode: asSkuCode(sku),
    availableQty: 0,
    reservedQty: 1,
    reservations: [{ orderId: ordFulfilled._id, qty: 1, expireAt: T0 + DAY_MS, paid: true }],
    items: [makeStockItem()],
    oldestCreatedAt: T0,
    version: 1,
    updatedAt: T0,
  };
  await assert.rejects(
    () =>
      dbFulfilledLeak.seedBatch(async () => {
        await dbFulfilledLeak.insert(COLLECTIONS.ORDERS, ordFulfilled);
        await dbFulfilledLeak.insert(COLLECTIONS.WEAVER_STOCK, stkFulfilledLeak);
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "Law 2 must reject leaked reservation on fulfilled OrderDoc",
  );

  const dbShadowStock = new InMemoryDb({ enforceWorldInvariants: true });
  const stkCanon: WeaverStockDoc = {
    _id: weaverStockId(w1._id, sku),
    weaverId: w1._id,
    skuCode: asSkuCode(sku),
    availableQty: 1,
    reservedQty: 0,
    reservations: [],
    items: [makeStockItem()],
    oldestCreatedAt: T0,
    version: 1,
    updatedAt: T0,
  };
  const stkShadow: WeaverStockDoc = {
    ...stkCanon,
    _id: asWeaverStockId("stk_shadow_dup_w1"),
  };
  await dbShadowStock.insert(COLLECTIONS.WEAVER_STOCK, stkCanon);
  await assert.rejects(
    () => dbShadowStock.insert(COLLECTIONS.WEAVER_STOCK, stkShadow),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "Law 2 must reject non-canonical/duplicate (weaverId, skuCode) WeaverStockDoc",
  );

  const dbPendingOnCancelled = new InMemoryDb({ enforceWorldInvariants: true });
  const ordCanc = mkOrder("ord_t17a_canc", { status: "refunded" });
  const pkgCanc = mkPkg("pkg_t17a_canc", {
    orderIds: [ordCanc._id],
    status: "cancelled_full",
    version: 2,
  });
  const pendingOfferOnCanc: DispatchOfferDoc = {
    _id: asDispatchOfferId("off_t17a_pending_canc"),
    packageId: pkgCanc._id,
    attemptNo: 1,
    weaverId: w1._id,
    matchTier: "same_region",
    status: "pending",
    offeredAt: T0,
    expireAt: T0 + DAY_MS,
    yarnAvailabilityConfirmed: false,
    version: 1,
  };
  await assert.rejects(
    () =>
      dbPendingOnCancelled.seedBatch(async () => {
        await dbPendingOnCancelled.insert(COLLECTIONS.ORDERS, ordCanc);
        await dbPendingOnCancelled.insert(COLLECTIONS.ORDER_PACKAGES, pkgCanc);
        await dbPendingOnCancelled.insert(COLLECTIONS.DISPATCH_OFFERS, pendingOfferOnCanc);
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "Law 5 must reject pending DispatchOfferDoc on non-offered (cancelled_full) package",
  );

  for (const illegalPkgStatus of ["cancelled_full", "waiting_dispatch", "offered"] as const) {
    const dbAcc = new InMemoryDb({ enforceWorldInvariants: true });
    const ord = mkOrder(`ord_t17a_acc_${illegalPkgStatus}`, {
      status: illegalPkgStatus === "cancelled_full" ? "refunded" : "paid",
    });
    const pkg = mkPkg(`pkg_t17a_acc_${illegalPkgStatus}`, {
      orderIds: [ord._id],
      status: illegalPkgStatus,
      ...(illegalPkgStatus === "offered" ? { assignedWeaverId: w1._id, attemptCount: 1 } : {}),
    });
    const acceptedOffer: DispatchOfferDoc = {
      _id: asDispatchOfferId(`off_t17a_acc_${illegalPkgStatus}`),
      packageId: pkg._id,
      attemptNo: 1,
      weaverId: w1._id,
      matchTier: "same_region",
      status: "accepted",
      offeredAt: T0,
      expireAt: T0 + DAY_MS,
      respondedAt: T0,
      yarnAvailabilityConfirmed: true,
      version: 2,
    };
    await assert.rejects(
      () =>
        dbAcc.seedBatch(async () => {
          await dbAcc.insert(COLLECTIONS.ORDERS, ord);
          await dbAcc.insert(COLLECTIONS.ORDER_PACKAGES, pkg);
          await dbAcc.insert(COLLECTIONS.DISPATCH_OFFERS, acceptedOffer);
        }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
      `Law 5 must reject accepted DispatchOfferDoc on package in status "${illegalPkgStatus}"`,
    );
  }

  const dbBoundMissingPkg = new InMemoryDb({ enforceWorldInvariants: true });
  const boundStickerMissing: BagStickerDoc = {
    _id: bagStickerId("ZJ26905-B261219-001"),
    code: "ZJ26905-B261219-001",
    weaverId: w1._id,
    batchId: asBagStickerBatchId("batch_t17a_1"),
    status: "bound",
    boundPackageId: asPackageId("pkg_t17a_nonexistent"),
    boundAt: T0,
    version: 2,
  };
  await assert.rejects(
    () => dbBoundMissingPkg.insert(COLLECTIONS.BAG_STICKERS, boundStickerMissing),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "Law 5 must reject bound BagStickerDoc referencing missing boundPackageId",
  );
});

test("T17a.2 (R2-01 WxCloudDbAdapter single-doc parity): WxCloudDbAdapter.insert rejects unattributed weaver-liability LedgerEntryDoc, negative/non-integer WeaverAccountDoc balances, empty/duplicate OrderPackageDoc.orderIds, and non-canonical WeaverStockDoc._id", async () => {
  const { rawDb } = createRawWxDatabase();
  const wx = new WxCloudDbAdapter(rawDb);
  const w1 = mkWeaver("usr_t17a_wx1");

  for (const liabCode of [
    LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL,
    LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
    LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT,
  ] as const) {
    const badEntry: LedgerEntryDoc = {
      _id: asLedgerEntryId(`le_t17a_nosub_${liabCode}`),
      eventType: "pkg_accrue",
      bizId: "pkg_t17a_wx",
      lines: [
        { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(500), creditFen: ZERO_FEN },
        { accountCode: liabCode, debitFen: ZERO_FEN, creditFen: asFen(500) },
      ],
      memo: "missing subAccountId on weaver liability",
      createdAt: T0,
    };
    await assert.rejects(
      () => wx.insert(COLLECTIONS.LEDGER_ENTRIES, badEntry),
      (err: unknown) => err instanceof AppError,
      `WxCloudDbAdapter.insert must reject ${liabCode} LedgerEntryDoc without subAccountId`,
    );
  }

  const badAccounts: WeaverAccountDoc[] = [
    {
      _id: asWeaverAccountId("wa_t17a_neg_pay"),
      userId: w1._id,
      yarnPoolBalanceFen: ZERO_FEN,
      payableBalanceFen: asFen(-100),
      depositFen: ZERO_FEN,
      version: 1,
      updatedAt: T0,
    },
    {
      _id: asWeaverAccountId("wa_t17a_nonint_dep"),
      userId: w1._id,
      yarnPoolBalanceFen: ZERO_FEN,
      payableBalanceFen: ZERO_FEN,
      depositFen: 12.5 as WeaverAccountDoc["depositFen"],
      version: 1,
      updatedAt: T0,
    },
  ];
  for (const badAcct of badAccounts) {
    await assert.rejects(
      () => wx.insert(COLLECTIONS.WEAVER_ACCOUNTS, badAcct),
      (err: unknown) => err instanceof AppError,
      `WxCloudDbAdapter.insert must reject invalid WeaverAccountDoc ${badAcct._id}`,
    );
  }

  const ord1 = mkOrder("ord_t17a_wx_pkg1");
  const pkgEmptyOrders: OrderPackageDoc = mkPkg("pkg_t17a_wx_empty", { orderIds: [] });
  const pkgDupOrders: OrderPackageDoc = mkPkg("pkg_t17a_wx_dup", { orderIds: [ord1._id, ord1._id] });
  await assert.rejects(
    () => wx.insert(COLLECTIONS.ORDER_PACKAGES, pkgEmptyOrders),
    (err: unknown) => err instanceof AppError,
    "WxCloudDbAdapter.insert must reject OrderPackageDoc with empty orderIds",
  );
  await assert.rejects(
    () => wx.insert(COLLECTIONS.ORDER_PACKAGES, pkgDupOrders),
    (err: unknown) => err instanceof AppError,
    "WxCloudDbAdapter.insert must reject OrderPackageDoc with duplicate orderIds",
  );

  const nonCanonStock: WeaverStockDoc = {
    _id: asWeaverStockId("stk_t17a_noncanonical"),
    weaverId: w1._id,
    skuCode: asSkuCode("TZ-SASA-01"),
    availableQty: 1,
    reservedQty: 0,
    reservations: [],
    items: [makeStockItem()],
    oldestCreatedAt: T0,
    version: 1,
    updatedAt: T0,
  };
  await assert.rejects(
    () => wx.insert(COLLECTIONS.WEAVER_STOCK, nonCanonStock),
    (err: unknown) => err instanceof AppError,
    "WxCloudDbAdapter.insert must reject non-canonical WeaverStockDoc._id !== weaverStockId(weaverId, skuCode)",
  );
});

test("T17a.3 (R2-03 + R2-04): reopenAlertTicketDoc & reopenCancelledYarnClaimTx enforce target status and version+1, and releaseStockReservationForOrderOrPackage clears reservedStockDocId on refunding OrderDoc", async () => {
  const db = new InMemoryDb({ enforceWorldInvariants: true });
  const tkt: TicketDoc = {
    _id: asTicketId("tkt_t17a_resolved"),
    userId: asUserId("usr_t17a_u1"),
    role: "weaver",
    type: "other",
    content: "initial alert",
    photoFileIds: [],
    status: "resolved",
    version: 3,
    createdAt: T0,
    updatedAt: T0,
  };
  await db.insert(COLLECTIONS.TICKETS, tkt);

  await assert.rejects(
    () =>
      reopenAlertTicketDoc(
        db,
        tkt._id,
        (cur) => cur.status === "resolved",
        (cur) => ({ ...cur, status: "processing", version: cur.version + 1 }),
      ),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "reopenAlertTicketDoc must reject target status !== 'open' with INVALID_STATE_TRANSITION",
  );

  await assert.rejects(
    () =>
      reopenAlertTicketDoc(
        db,
        tkt._id,
        (cur) => cur.status === "resolved",
        (cur) => ({ ...cur, status: "open", version: cur.version }),
      ),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "reopenAlertTicketDoc must reject target version !== cur.version + 1 with INVALID_STATE_TRANSITION",
  );

  const reopenedTkt = await reopenAlertTicketDoc(
    db,
    tkt._id,
    (cur) => cur.status === "resolved",
    (cur) => ({ ...cur, status: "open", version: cur.version + 1, updatedAt: T0 + 1000 }),
  );
  assert.equal(reopenedTkt.updated, true);
  assert.equal(reopenedTkt.doc?.status, "open");
  assert.equal(reopenedTkt.doc?.version, 4);

  const claim: YarnClaimDoc = {
    _id: asYarnClaimId("yc_t17a_cancelled"),
    weaverId: asUserId("usr_t17a_w_yc"),
    weekKey: "2026-W51",
    sendAddrId: asAddressId("addr_t17a_1"),
    items: [
      {
        yarnCode: asYarnCode("YARN-01"),
        supplierSkuCode: "SUP-01",
        qty: 2,
        unitWeightG: 50,
        unitCostFen: asFen(300),
      },
    ],
    totalQty: 2,
    materialsCostFen: asFen(600),
    shippingFeeFen: ZERO_FEN,
    status: "cancelled",
    version: 2,
    createdAt: T0,
  };
  await db.insert(COLLECTIONS.YARN_CLAIMS, claim);

  await assert.rejects(
    () =>
      reopenCancelledYarnClaimTx(db, claim._id, 2, {
        ...claim,
        status: "received",
        version: 3,
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "reopenCancelledYarnClaimTx must reject nextDoc.status !== 'confirmed' with INVALID_STATE_TRANSITION",
  );

  await assert.rejects(
    () =>
      reopenCancelledYarnClaimTx(db, claim._id, 2, {
        ...claim,
        status: "confirmed",
        version: 2,
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "reopenCancelledYarnClaimTx must reject nextDoc.version !== expectedVersion + 1 with INVALID_STATE_TRANSITION",
  );

  const reopenedClaim = await reopenCancelledYarnClaimTx(db, claim._id, 2, {
    ...claim,
    status: "confirmed",
    version: 3,
  });
  assert.equal(reopenedClaim.updated, true);
  assert.equal(reopenedClaim.doc?.status, "confirmed");
  assert.equal(reopenedClaim.doc?.version, 3);

  const sku = "TZ-SASA-01";
  const wRef = mkWeaver("usr_t17a_w_ref");
  const stkId = weaverStockId(wRef._id, sku);
  const ordRefunding: OrderDoc = mkOrder("ord_t17a_refunding", {
    skuCode: sku,
    qty: 1,
    status: "refunding",
    reservedStockDocId: stkId,
  });
  const stkRefunding: WeaverStockDoc = {
    _id: stkId,
    weaverId: wRef._id,
    skuCode: asSkuCode(sku),
    availableQty: 0,
    reservedQty: 1,
    reservations: [{ orderId: ordRefunding._id, qty: 1, expireAt: T0 + DAY_MS, paid: true }],
    items: [makeStockItem()],
    oldestCreatedAt: T0,
    version: 1,
    updatedAt: T0,
  };
  await db.seedBatch(async () => {
    await db.insert(COLLECTIONS.WEAVER_STOCK, stkRefunding);
    await db.insert(COLLECTIONS.ORDERS, ordRefunding);
  });

  const releasedUnits = await releaseStockReservationForOrderOrPackage(db, {
    orderIds: [ordRefunding._id],
    nowUtcMs: T0 + 2000,
  });
  assert.equal(releasedUnits, 1);
  const updatedOrd = await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordRefunding._id);
  assert.equal(updatedOrd?.status, "refunding");
  assert.equal(
    updatedOrd?.reservedStockDocId,
    undefined,
    "releaseStockReservationForOrderOrPackage must clear reservedStockDocId on refunding OrderDoc",
  );
});

test("T17a.4 (R2-05 + R2-06): isolated tmpdir negative-tsc rejects field typos in loadHeadPattern/handleTicketSubmit/handleTicketList/catalogUpsert/pubUpsert and missing ActionPayloadSpec mapValues, and webhook.wxpay validates headers mapValues at runtime", () => {
  assert.throws(
    () =>
      validateCloudActionPayload("webhook.wxpay", {
        headers: { sig: 123, bad: null },
        rawBody: "{}",
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    "validateCloudActionPayload('webhook.wxpay', ...) must reject non-string and null header values with VALIDATION_ERROR",
  );

  assert.doesNotThrow(() =>
    validateCloudActionPayload("webhook.wxpay", {
      headers: { "wechatpay-signature": "sig_ok", "wechatpay-nonce": undefined },
      rawBody: "{}",
    }),
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t17a-cloud-tsc-"));
  try {
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(tmpDir, "node_modules"), "dir");
    const tmpPackagesDir = path.join(tmpDir, "packages");
    fs.mkdirSync(tmpPackagesDir, { recursive: true });
    fs.symlinkSync(path.join(ROOT, "packages/shared"), path.join(tmpPackagesDir, "shared"), "dir");

    const srcCloudDir = path.join(ROOT, "packages/cloud/src");
    const dstCloudDir = path.join(tmpDir, "packages/cloud/src");
    fs.cpSync(srcCloudDir, dstCloudDir, {
      recursive: true,
      filter: (s) => !s.includes(`${path.sep}__tests__`) && !s.includes(`${path.sep}__repro__`),
    });

    const mutSpecs: ReadonlyArray<{
      label: string;
      relFile: string;
      search: string;
      replace: string;
      expectedToken: string;
    }> = [
      {
        label: "loadHeadPattern payload field typo",
        relFile: "runtime/routes/weaver.ts",
        search: 'requireString(p.packageId, "packageId", 80)',
        replace: 'requireString(p.nonExistentHeadPatternTypoR205, "packageId", 80)',
        expectedToken: "nonExistentHeadPatternTypoR205",
      },
      {
        label: "handleTicketSubmit payload field typo",
        relFile: "runtime/routes/helpers.ts",
        search: 'requireString(payload.content, "content", 2000)',
        replace: 'requireString(payload.nonExistentTicketSubmitTypoR205, "content", 2000)',
        expectedToken: "nonExistentTicketSubmitTypoR205",
      },
      {
        label: "handleTicketList payload field typo",
        relFile: "runtime/routes/helpers.ts",
        search: 'optionalBoundedInt(payload.limit, "limit", 1, 100)',
        replace: 'optionalBoundedInt(payload.nonExistentTicketListTypoR205, "limit", 1, 100)',
        expectedToken: "nonExistentTicketListTypoR205",
      },
      {
        label: "catalogUpsert parse callback raw payload field typo",
        relFile: "runtime/routes/admin.ts",
        search: 'catalogUpsert("upsertYarn", adminSession.parseUpsertYarnPayload,',
        replace:
          'catalogUpsert("upsertYarn", (raw) => { void raw.nonExistentCatalogUpsertTypoR205; return adminSession.parseUpsertYarnPayload(raw); },',
        expectedToken: "nonExistentCatalogUpsertTypoR205",
      },
      {
        label: "pubUpsert parse callback raw payload field typo",
        relFile: "runtime/routes/admin.ts",
        search: 'pubUpsert("upsertStyle", adminSession.parseUpsertStylePayload,',
        replace:
          'pubUpsert("upsertStyle", (raw) => { void raw.nonExistentPubUpsertTypoR205; return adminSession.parseUpsertStylePayload(raw); },',
        expectedToken: "nonExistentPubUpsertTypoR205",
      },
      {
        label: "ActionPayloadSpec missing mapValues on stockBySku",
        relFile: "runtime/payloadValidatorSpecsAdmin.ts",
        search: "    mapValues: { stockBySku: \"number\" },\n",
        replace: "",
        expectedToken: "payloadValidatorSpecsAdmin.ts",
      },
    ];

    for (const m of mutSpecs) {
      const absFile = path.join(dstCloudDir, m.relFile);
      const orig = fs.readFileSync(absFile, "utf8");
      const mutated = orig.replace(m.search, m.replace);
      assert.notEqual(mutated, orig, `Expected target in ${m.relFile} for [${m.label}]`);
      fs.writeFileSync(absFile, mutated, "utf8");
    }

    const tmpTsconfig = path.join(tmpDir, "tsconfig.cloud-probe.json");
    fs.writeFileSync(
      tmpTsconfig,
      JSON.stringify(
        {
          extends: path.join(ROOT, "tsconfig.json"),
          compilerOptions: {
            paths: {
              "@wxtz/shared": ["./packages/shared/src/index.ts"],
              "@wxtz/cloud": ["./packages/cloud/src/index.ts"],
            },
          },
          include: [path.join(dstCloudDir, "**/*.ts")],
        },
        null,
        2,
      ),
      "utf8",
    );

    const res = spawnSync(process.execPath, [TSC_BIN, "-p", tmpTsconfig, "--noEmit", "--pretty", "false"], {
      cwd: tmpDir,
      encoding: "utf8",
    });
    const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    assert.notEqual(res.status, 0, "Expected negative-tsc to fail on R2-05 & R2-06 mutations");

    for (const m of mutSpecs) {
      assert.ok(
        out.includes(m.expectedToken),
        `Expected negative-tsc diagnostic containing "${m.expectedToken}" for [${m.label}], got:\n${out}`,
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

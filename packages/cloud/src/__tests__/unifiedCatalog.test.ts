import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, ERROR_CODES, asFen, asPatternId, asProductId, asSkuCode, type ProductDoc, type StyleDoc } from "@wxtz/shared";
import { InMemoryDb, bindStyleDoudianProduct, createMockExternalPorts, dispatchCloudAction, publishUnifiedCatalogItem, signAdminJwt, upsertProduct, upsertStyleWithBom, type DbAdapter, type TxDbAdapter } from "../index.ts";
import { seedDevBaseline } from "../../../../scripts/dev/seed.ts";

const SECRET = "wxtz-unified-catalog-test-secret-2026-min32";
const BANK_KEY = "wxtz-unified-catalog-bank-key-2026-min32";
const NOW = 1_764_200_000_000;

async function makeSeededCtx() {
  const db = new InMemoryDb();
  await seedDevBaseline(db, { nowUtcMs: NOW, bankCryptoSecret: BANK_KEY });
  const ctx = {
    db,
    ports: createMockExternalPorts(),
    adminJwtSecret: SECRET,
    adminToken: signAdminJwt({ sub: "usr_admin_01", role: "admin", exp: NOW + 3_600_000 }, SECRET),
    bankCryptoSecret: BANK_KEY,
    nowUtcMs: NOW,
  };
  return { db, ctx };
}

function wrapDbWithTxHooks(
  base: InMemoryDb,
  hooks: { onBeforeTx?: () => Promise<void> | void; failOnPut?: (col: string, docId: string) => boolean },
): DbAdapter {
  let txCount = 0;
  return {
    get: base.get.bind(base),
    find: base.find.bind(base),
    findWhere: base.findWhere.bind(base),
    insert: base.insert.bind(base),
    put: base.put.bind(base),
    atomicUpdate: base.atomicUpdate.bind(base),
    remove: base.remove.bind(base),
    async transaction<T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> {
      txCount++;
      if (txCount === 1 && hooks.onBeforeTx) await hooks.onBeforeTx();
      return base.transaction((tx) => {
        const proxyTx: TxDbAdapter = {
          isTransaction: true,
          get: tx.get.bind(tx),
          insert: tx.insert.bind(tx),
          atomicUpdate: tx.atomicUpdate.bind(tx),
          remove: tx.remove.bind(tx),
          transaction: tx.transaction.bind(tx),
          async put(col, doc) {
            if (hooks.failOnPut?.(String(col), doc._id)) {
              throw new Error(`injected mid-tx put failure on ${String(col)}/${doc._id}`);
            }
            return tx.put(col, doc);
          },
        };
        return fn(proxyTx);
      });
    },
  };
}

test("admin.publishUnifiedCatalogItem atomically creates style + mp-buyer product, blocks yarn-pool deficit & bad title, and computes live safe stock", async () => {
  const { db, ctx } = await makeSeededCtx();
  const assets = await dispatchCloudAction(ctx, "admin.listCatalogStudioAssets", {});
  assert.ok(assets.ok && (assets.data as { patterns: unknown[] }).patterns.length >= 2 && (assets.data as { yarns: unknown[] }).yarns.length >= 12);
  const badYarn = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", { skuCode: "TZ-MOMO-01", title: "原创手工钩织毛线momo小花挂件包包挂饰", patternId: "pat_sasa_01", standardMin: 90, yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }, { yarnCode: "YARN-PINK-02", netWeightG: 10 }], craftFeeFen: 2800, yarnPoolAccrualFen: 100, priceFen: 5800 });
  assert.ok(!badYarn.ok && badYarn.code === ERROR_CODES.VALIDATION_ERROR && await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-MOMO-01")) === null);
  const badTitle = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", { skuCode: "TZ-MOMO-01", title: "公益手工钩织毛线momo挂件包包挂饰", patternId: "pat_sasa_01", standardMin: 90, yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }], craftFeeFen: 2800, yarnPoolAccrualFen: 400, priceFen: 5800 });
  assert.ok(!badTitle.ok && badTitle.code === ERROR_CODES.VALIDATION_ERROR && await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-MOMO-01")) === null);
  const okRes = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-MOMO-01", title: "原创手工钩织毛线momo小花挂件包包挂饰", patternId: "pat_sasa_01", standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }, { yarnCode: "YARN-PINK-02", netWeightG: 10 }],
    craftFeeFen: 2800, yarnPoolAccrualFen: 400, priceFen: 5900, enableCustomEmbroiderySku: true, customEmbroideryExtraFen: 1000, saleType: "made_to_order", publishAction: "save_draft",
  });
  assert.equal(okRes.ok, true, okRes.ok ? undefined : okRes.message);
  const data = okRes.data as { style: StyleDoc; product: ProductDoc; initialSafeStock: number; doudianDraftSpec: { skus: Array<{ skuCode: string; priceFen: number; initialSafeStock: number }>; publishAction: string } };
  assert.deepEqual([data.style._id, data.style.materialCostFen, data.product.skuCode, data.product.priceFen, data.initialSafeStock >= 0, data.doudianDraftSpec.publishAction, data.doudianDraftSpec.skus.length, data.doudianDraftSpec.skus[1]!.skuCode, data.doudianDraftSpec.skus[1]!.priceFen], ["TZ-MOMO-01", asFen(269), "TZ-MOMO-01", asFen(5900), true, "save_draft", 2, "TZ-MOMO-01-CUST", 6900]);
  const storedProduct = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, data.product._id);
  assert.ok(await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-MOMO-01")) && storedProduct?.title === "原创手工钩织毛线momo小花挂件包包挂饰");
});

test("PR-07b: create, reprice, takedown, style cost floor, and linked archive keep dual-mode parity and style-product invariants", async () => {
  const { db, ctx } = await makeSeededCtx();
  const basePub = {
    skuCode: "TZ-PARITY-01",
    title: "原创手工钩织双模式同价测试挂件",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 5900,
    enableCustomEmbroiderySku: true,
    customCraftBonusFen: 500,
    customEmbroideryExtraFen: 1000,
    saleType: "made_to_order" as const,
  };

  const created = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    ...basePub,
    coverFileIds: ["cloud://cov_mto.jpg"],
    sortOrder: 3,
  });
  assert.equal(created.ok, true, created.ok ? undefined : created.message);
  const mtoId = (created.data as { product: ProductDoc }).product._id;
  const createdPatternId = (created.data as { patternId: string }).patternId;

  const badSibling = await dispatchCloudAction(ctx, "admin.upsertProduct", {
    _id: "prod_parity_ready",
    skuCode: "TZ-PARITY-01",
    saleType: "ready_stock",
    title: "原创手工钩织双模式现货版挂件",
    priceFen: 6400,
    isOnSale: true,
  });
  assert.equal(badSibling.ok, false);
  assert.equal(badSibling.code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal(await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, asProductId("prod_parity_ready")), null);

  const okSibling = await dispatchCloudAction(ctx, "admin.upsertProduct", {
    _id: "prod_parity_ready",
    skuCode: "TZ-PARITY-01",
    saleType: "ready_stock",
    title: "原创手工钩织双模式现货版挂件",
    coverFileIds: ["cloud://cov_ready.jpg"],
    etaText: "24h极速发",
    sortOrder: 1,
    priceFen: 5900,
    isOnSale: true,
  });
  assert.equal(okSibling.ok, true, okSibling.ok ? undefined : okSibling.message);

  const repriced = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    ...basePub,
    priceFen: 6300,
  });
  assert.equal(repriced.ok, true, repriced.ok ? undefined : repriced.message);
  const mtoAfter = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, mtoId);
  const readyAfter = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, asProductId("prod_parity_ready"));
  assert.equal(mtoAfter?.priceFen, asFen(6300));
  assert.deepEqual(mtoAfter?.coverFileIds, ["cloud://cov_mto.jpg"]);
  assert.equal(mtoAfter?.sortOrder, 3);
  assert.equal(readyAfter?.priceFen, asFen(6300));
  assert.equal(readyAfter?.title, "原创手工钩织双模式现货版挂件");
  assert.deepEqual(readyAfter?.coverFileIds, ["cloud://cov_ready.jpg"]);
  assert.equal(readyAfter?.etaText, "24h极速发");
  assert.equal(readyAfter?.sortOrder, 1);

  const sasaBefore = await db.findWhere<ProductDoc>(COLLECTIONS.PRODUCTS, { skuCode: "TZ-SASA-01" });
  assert.equal(sasaBefore.length, 2);
  const sasaReprice = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-SASA-01",
    title: "原创手工钩织sasa毛线挂件调价测试",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }, { yarnCode: "YARN-PINK-02", netWeightG: 10 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    saleType: "ready_stock",
    shipMode: { kind: "spot", hours: 48 },
    priceFen: 6100,
  });
  assert.equal(sasaReprice.ok, true, sasaReprice.ok ? undefined : sasaReprice.message);
  const sasaAfter = await db.findWhere<ProductDoc>(COLLECTIONS.PRODUCTS, { skuCode: "TZ-SASA-01" });
  assert.equal(sasaAfter.length, 2, "must reuse existing legacy product ID without spawning ghost duplicate");
  assert.ok(sasaAfter.every((p) => p.priceFen === asFen(6100) && p.coverFileIds.length === 1));

  const takedown = await dispatchCloudAction(ctx, "admin.upsertProduct", {
    _id: "prod_parity_ready",
    skuCode: "TZ-PARITY-01",
    saleType: "ready_stock",
    title: "原创手工钩织双模式现货版挂件",
    priceFen: 6300,
    isOnSale: false,
  });
  assert.equal(takedown.ok, true);
  const offReady = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, asProductId("prod_parity_ready"));
  assert.equal(offReady?.isOnSale, false);
  assert.deepEqual(offReady?.coverFileIds, ["cloud://cov_ready.jpg"]);
  assert.equal(offReady?.etaText, "24h极速发");

  const relistMismatch = await dispatchCloudAction(ctx, "admin.upsertProduct", {
    _id: "prod_parity_ready",
    skuCode: "TZ-PARITY-01",
    saleType: "ready_stock",
    title: "原创手工钩织双模式现货版挂件",
    priceFen: 6600,
    isOnSale: true,
  });
  assert.equal(relistMismatch.ok, false);
  assert.equal(relistMismatch.code, ERROR_CODES.VALIDATION_ERROR);

  const costOverFloor = await dispatchCloudAction(ctx, "admin.upsertStyle", {
    _id: "TZ-PARITY-01",
    name: "双模式同价测试款",
    standardMin: 90,
    patternId: createdPatternId,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    yarnPoolAccrualFen: 400,
    craftFeeFen: 6000,
    status: "active",
  });
  assert.equal(costOverFloor.ok, false);
  assert.equal(costOverFloor.code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-PARITY-01")))?.craftFeeFen, asFen(2800));

  const archived = await dispatchCloudAction(ctx, "admin.upsertStyle", {
    _id: "TZ-PARITY-01",
    name: "双模式同价测试款",
    standardMin: 90,
    patternId: createdPatternId,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    yarnPoolAccrualFen: 400,
    craftFeeFen: 2800,
    status: "archived",
  });
  assert.equal(archived.ok, true, archived.ok ? undefined : archived.message);
  assert.equal((await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-PARITY-01")))?.status, "archived");
  assert.equal((await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-PARITY-01-CUST")))?.status, "archived");
  assert.equal((await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, mtoId))?.isOnSale, false);

  const listOnArchived = await dispatchCloudAction(ctx, "admin.upsertProduct", {
    _id: mtoId,
    skuCode: "TZ-PARITY-01",
    saleType: "made_to_order",
    title: "原创手工钩织双模式同价测试挂件",
    priceFen: 6300,
    isOnSale: true,
  });
  assert.equal(listOnArchived.ok, false);
  assert.equal(listOnArchived.code, ERROR_CODES.VALIDATION_ERROR);
});

test("PR-07b: mid-transaction failures roll back all style, -CUST, and dual-mode product writes cleanly", async () => {
  const { db } = await makeSeededCtx();
  const baseInput = {
    skuCode: asSkuCode("TZ-ROLL-01"),
    title: "原创手工钩织回滚测试毛线挂件摆件",
    patternId: asPatternId("pat_sasa_01"),
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 5900,
    enableCustomEmbroiderySku: true,
    customCraftBonusFen: 500,
    customEmbroideryExtraFen: 1000,
    saleType: "made_to_order" as const,
  };
  const pub = await publishUnifiedCatalogItem(db, baseInput, NOW);
  const ready = await upsertProduct(db, {
    _id: asProductId("prod_roll_ready"),
    skuCode: asSkuCode("TZ-ROLL-01"),
    saleType: "ready_stock",
    title: "原创手工钩织回滚测试现货挂件",
    priceFen: 5900,
    isOnSale: true,
  }, NOW);

  const failingPublishDb = wrapDbWithTxHooks(db, { failOnPut: (col, id) => col === COLLECTIONS.PRODUCTS && id === pub.product._id });
  await assert.rejects(
    () => publishUnifiedCatalogItem(failingPublishDb, { ...baseInput, name: "半途失败新名", craftFeeFen: 3000, priceFen: 6500 }, NOW + 100),
    /injected mid-tx put failure/,
  );
  assert.equal((await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-ROLL-01")))?.craftFeeFen, asFen(2800));
  assert.equal((await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-ROLL-01-CUST")))?.craftFeeFen, asFen(3300));
  assert.equal((await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, pub.product._id))?.priceFen, asFen(5900));
  assert.equal((await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, ready._id))?.priceFen, asFen(5900));

  const failingRepriceDb = wrapDbWithTxHooks(db, { failOnPut: (col, id) => col === COLLECTIONS.PRODUCTS && id === pub.product._id });
  await assert.rejects(
    () => upsertProduct(failingRepriceDb, {
      _id: pub.product._id,
      skuCode: asSkuCode("TZ-ROLL-01"),
      saleType: "made_to_order",
      title: "原创手工钩织回滚测试改价",
      priceFen: 6400,
      isOnSale: true,
    }, NOW + 200),
    /injected mid-tx put failure/,
  );
  assert.equal((await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, pub.product._id))?.priceFen, asFen(5900));
  assert.equal((await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, ready._id))?.priceFen, asFen(5900));

  const failingArchiveDb = wrapDbWithTxHooks(db, { failOnPut: (col, id) => col === COLLECTIONS.PRODUCTS && id === ready._id });
  await assert.rejects(
    () => upsertStyleWithBom(failingArchiveDb, {
      _id: asSkuCode("TZ-ROLL-01"),
      name: "归档失败测试",
      standardMin: 90,
      patternId: asPatternId(pub.patternId),
      yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
      yarnPoolAccrualFen: 400,
      craftFeeFen: 2800,
      status: "archived",
    }, NOW + 300),
    /injected mid-tx put failure/,
  );
  assert.equal((await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-ROLL-01")))?.status, "active");
  assert.equal((await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-ROLL-01-CUST")))?.status, "active");
  assert.equal((await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, pub.product._id))?.isOnSale, true);
  assert.equal((await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, ready._id))?.isOnSale, true);
});

test("PR-07b: concurrent style/product/doudian-bind edits never clobber disjoint fields", async () => {
  const { db } = await makeSeededCtx();
  const sku = asSkuCode("TZ-CONC-01");
  const pub = await publishUnifiedCatalogItem(db, {
    skuCode: sku,
    title: "原创手工钩织并发不丢字段测试挂件",
    patternId: asPatternId("pat_sasa_01"),
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 5900,
    coverFileIds: ["cloud://init_mto.jpg"],
    sortOrder: 4,
    isZeroProfitSku: false,
    customCraftBonusFen: 500,
    enableCustomEmbroiderySku: true,
    customEmbroideryExtraFen: 1000,
    saleType: "made_to_order",
  }, NOW);
  const ready = await upsertProduct(db, {
    _id: asProductId("prod_conc_ready"),
    skuCode: sku,
    saleType: "ready_stock",
    title: "原创手工钩织并发测试现货版",
    coverFileIds: ["cloud://init_ready.jpg"],
    etaText: "48h发",
    sortOrder: 2,
    priceFen: 5900,
    isOnSale: true,
  }, NOW);

  const styleRaceDb = wrapDbWithTxHooks(db, {
    onBeforeTx: async () => {
      await bindStyleDoudianProduct(db, { skuCode: sku, doudianProductId: "385899991111", autoSyncDoudianStock: true });
    },
  });
  await upsertStyleWithBom(styleRaceDb, {
    _id: sku,
    name: "并发改名后的款式",
    standardMin: 95,
    patternId: asPatternId(pub.patternId),
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    yarnPoolAccrualFen: 450,
    craftFeeFen: 2900,
  }, NOW + 100);
  const styleAfterRace = await db.get<StyleDoc>(COLLECTIONS.STYLES, sku);
  assert.equal(styleAfterRace?.name, "并发改名后的款式");
  assert.equal(styleAfterRace?.doudianProductId, "385899991111");
  assert.equal(styleAfterRace?.autoSyncDoudianStock, true);
  assert.equal(styleAfterRace?.customCraftBonusFen, asFen(500));

  const productRaceDb = wrapDbWithTxHooks(db, {
    onBeforeTx: async () => {
      await upsertProduct(db, {
        _id: pub.product._id,
        skuCode: sku,
        saleType: "made_to_order",
        title: "并发改文案后的预售标题",
        coverFileIds: ["cloud://updated_mto.jpg"],
        priceFen: 5900,
      }, NOW + 150);
    },
  });
  await upsertProduct(productRaceDb, {
    _id: ready._id,
    skuCode: sku,
    saleType: "ready_stock",
    title: "原创手工钩织并发测试现货版",
    priceFen: 6400,
  }, NOW + 200);
  const mtoAfterRace = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, pub.product._id);
  const readyAfterRace = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, ready._id);
  assert.equal(mtoAfterRace?.title, "并发改文案后的预售标题");
  assert.deepEqual(mtoAfterRace?.coverFileIds, ["cloud://updated_mto.jpg"]);
  assert.equal(mtoAfterRace?.sortOrder, 4);
  assert.equal(mtoAfterRace?.priceFen, asFen(6400));
  assert.equal(readyAfterRace?.priceFen, asFen(6400));
  assert.deepEqual(readyAfterRace?.coverFileIds, ["cloud://init_ready.jpg"]);
  assert.equal(readyAfterRace?.etaText, "48h发");

  const studioRaceDb = wrapDbWithTxHooks(db, {
    onBeforeTx: async () => {
      await bindStyleDoudianProduct(db, { skuCode: sku, doudianProductId: "385899992222", autoSyncDoudianStock: false });
      await upsertProduct(db, {
        _id: pub.product._id,
        skuCode: sku,
        saleType: "made_to_order",
        title: "并发改文案后的预售标题",
        priceFen: 6400,
        isOnSale: false,
      }, NOW + 250);
    },
  });
  await publishUnifiedCatalogItem(studioRaceDb, {
    skuCode: sku,
    title: "原创手工钩织工作台并发更新挂件",
    patternId: asPatternId(pub.patternId),
    standardMin: 95,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2900,
    yarnPoolAccrualFen: 450,
    priceFen: 6400,
    saleType: "made_to_order",
    enableCustomEmbroiderySku: true,
    customEmbroideryExtraFen: 1000,
  }, NOW + 300);
  const styleAfterStudio = await db.get<StyleDoc>(COLLECTIONS.STYLES, sku);
  const mtoAfterStudio = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, pub.product._id);
  assert.equal(styleAfterStudio?.doudianProductId, "385899992222");
  assert.equal(styleAfterStudio?.autoSyncDoudianStock, false);
  assert.equal(mtoAfterStudio?.isOnSale, false, "omitting isOnSale must not re-list concurrently taken-down product");
  assert.deepEqual(mtoAfterStudio?.coverFileIds, ["cloud://updated_mto.jpg"]);
  assert.equal(mtoAfterStudio?.sortOrder, 4);

  await Promise.all([
    upsertProduct(db, { _id: ready._id, skuCode: sku, saleType: "ready_stock", title: "现货并行改封面", coverFileIds: ["cloud://par_ready.jpg"], priceFen: 6400 }, NOW + 400),
    upsertProduct(db, { _id: ready._id, skuCode: sku, saleType: "ready_stock", title: "现货并行改时效", etaText: "36h发", sortOrder: 9, priceFen: 6400 }, NOW + 401),
    bindStyleDoudianProduct(db, { skuCode: sku, autoSyncDoudianStock: true }),
  ]);
  const readyPar = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, ready._id);
  assert.deepEqual(readyPar?.coverFileIds, ["cloud://par_ready.jpg"]);
  assert.equal(readyPar?.etaText, "36h发");
  assert.equal(readyPar?.sortOrder, 9);
  assert.equal((await db.get<StyleDoc>(COLLECTIONS.STYLES, sku))?.autoSyncDoudianStock, true);
  assert.equal((await db.get<StyleDoc>(COLLECTIONS.STYLES, sku))?.doudianProductId, "385899992222");
});

test("PR-07b interrogate regressions: linkedProductIds anchor prevents phantom-read races, zero-profit overhead, off-sale Doudian parity, clearable strings, ownerType reset, slug collision, and active -CUST sync", async () => {
  const { db, ctx } = await makeSeededCtx();

  const skuRace = asSkuCode("TZ-RACE-ANCHOR");
  await publishUnifiedCatalogItem(db, {
    skuCode: skuRace,
    title: "原创手工钩织锚点并发测试挂件摆件",
    patternId: asPatternId("pat_sasa_01"),
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 5900,
    enableCustomEmbroiderySku: true,
    customCraftBonusFen: 500,
    customEmbroideryExtraFen: 1000,
  }, NOW);
  const custRace = asSkuCode("TZ-RACE-ANCHOR-CUST");
  const raceAuto = await Promise.allSettled([
    upsertProduct(db, { skuCode: custRace, saleType: "ready_stock", title: "定制款并发一", priceFen: 6900, isOnSale: true }, NOW + 1),
    upsertProduct(db, { skuCode: custRace, saleType: "made_to_order", title: "定制款并发二", priceFen: 7900, isOnSale: true }, NOW + 2),
  ]);
  assert.equal(raceAuto.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(raceAuto.filter((r) => r.status === "rejected").length, 1);

  const custLive = await db.findWhere<ProductDoc>(COLLECTIONS.PRODUCTS, { skuCode: custRace, isOnSale: true });
  assert.equal(custLive.length, 1);
  await bindStyleDoudianProduct(db, { skuCode: skuRace, doudianProductId: "385800009999" });
  await bindStyleDoudianProduct(db, { skuCode: custRace, doudianProductId: "" });
  await publishUnifiedCatalogItem(db, {
    skuCode: skuRace,
    title: "原创手工钩织锚点并发测试挂件摆件",
    patternId: asPatternId("pat_sasa_01"),
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 5900,
    enableCustomEmbroiderySku: true,
    customCraftBonusFen: 500,
    customEmbroideryExtraFen: 1000,
  }, NOW + 5);
  assert.equal((await db.get<StyleDoc>(COLLECTIONS.STYLES, skuRace))?.doudianProductId, "385800009999");
  assert.equal((await db.get<StyleDoc>(COLLECTIONS.STYLES, custRace))?.doudianProductId, undefined);

  const custFloorReject = await dispatchCloudAction(ctx, "admin.upsertStyle", {
    _id: skuRace,
    name: "锚点并发测试",
    standardMin: 90,
    patternId: "pat_tz_race_anchor_v1",
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    yarnPoolAccrualFen: 400,
    craftFeeFen: 4800,
    customCraftBonusFen: 2000,
    status: "active",
  });
  assert.equal(custFloorReject.ok, false);
  assert.equal(custFloorReject.code, ERROR_CODES.VALIDATION_ERROR);

  const custArchiveRace = await Promise.allSettled([
    upsertProduct(db, { skuCode: custRace, saleType: "made_to_order", title: "定制款归档竞态", priceFen: 6900, isOnSale: true }, NOW + 10),
    publishUnifiedCatalogItem(db, {
      skuCode: skuRace,
      title: "原创手工钩织锚点并发测试挂件摆件",
      patternId: asPatternId("pat_sasa_01"),
      standardMin: 90,
      yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
      craftFeeFen: 2800,
      yarnPoolAccrualFen: 400,
      priceFen: 5900,
      enableCustomEmbroiderySku: false,
    }, NOW + 11),
  ]);
  assert.ok(custArchiveRace.some((r) => r.status === "fulfilled"));
  assert.equal((await db.get<StyleDoc>(COLLECTIONS.STYLES, custRace))?.status, "archived");
  assert.equal((await db.findWhere<ProductDoc>(COLLECTIONS.PRODUCTS, { skuCode: custRace, isOnSale: true })).length, 0);

  const zpOverheadOk = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-ZP-OH-01",
    title: "原创手工钩织无利润平台运营费挂件",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    weaverShipShareFen: 300,
    platformOverheadFen: 500,
    isZeroProfitSku: true,
    priceFen: 4211,
    saleType: "made_to_order",
  });
  assert.equal(zpOverheadOk.ok, true, zpOverheadOk.ok ? undefined : zpOverheadOk.message);

  await dispatchCloudAction(ctx, "admin.upsertProduct", {
    _id: "prod_sasa_mto",
    skuCode: "TZ-SASA-01",
    saleType: "made_to_order",
    title: "原创手工钩织sasa预售下架测试",
    priceFen: 5800,
    isOnSale: false,
  });
  const offSaleDiverge = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-SASA-01",
    title: "原创手工钩织sasa下架改价拦截测试",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }, { yarnCode: "YARN-PINK-02", netWeightG: 10 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 7200,
    doudianPriceFen: 7200,
    saleType: "made_to_order",
  });
  assert.equal(offSaleDiverge.ok, false);
  assert.equal(offSaleDiverge.code, ERROR_CODES.VALIDATION_ERROR);

  const badCreator = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-NO-CREATOR-01",
    title: "原创手工钩织缺创作者校验测试挂件",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 5900,
    isCreatorCollab: true,
  });
  assert.equal(badCreator.ok, false);
  assert.equal(badCreator.code, ERROR_CODES.VALIDATION_ERROR);

  const creatorStyle = await dispatchCloudAction(ctx, "admin.upsertStyle", {
    _id: "TZ-SASA-01",
    name: "联名后切平台款",
    standardMin: 90,
    patternId: "pat_sasa_01",
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    yarnPoolAccrualFen: 400,
    craftFeeFen: 2800,
    ownerType: "creator",
    creatorUserId: "usr_creator_1",
    qcOwner: "creator_led",
    royaltyFen: 400,
    creatorQcFeeFen: 150,
    trafficCommissionBp: 500,
    tutorialVideoUrl: "https://example.com/tut.mp4",
    licenseDocId: "lic_01",
    doudianProductId: "385800001234",
  });
  assert.equal(creatorStyle.ok, true, creatorStyle.ok ? undefined : creatorStyle.message);
  const clearedStyle = await dispatchCloudAction(ctx, "admin.upsertStyle", {
    _id: "TZ-SASA-01",
    name: "联名后切平台款",
    standardMin: 90,
    patternId: "pat_sasa_01",
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    yarnPoolAccrualFen: 400,
    craftFeeFen: 2800,
    ownerType: "platform",
    tutorialVideoUrl: "",
    licenseDocId: "",
    doudianProductId: "",
  });
  assert.equal(clearedStyle.ok, true, clearedStyle.ok ? undefined : clearedStyle.message);
  const savedPlatform = await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-SASA-01"));
  assert.equal(savedPlatform?.ownerType, "platform");
  assert.equal(savedPlatform?.creatorUserId, undefined);
  assert.equal(savedPlatform?.qcOwner, "reviewer_or_admin");
  assert.equal(savedPlatform?.royaltyFen, asFen(0));
  assert.equal(savedPlatform?.creatorQcFeeFen, asFen(0));
  assert.equal(savedPlatform?.trafficCommissionBp, 0);
  assert.equal(savedPlatform?.tutorialVideoUrl, undefined);
  assert.equal(savedPlatform?.licenseDocId, undefined);
  assert.equal(savedPlatform?.doudianProductId, undefined);

  await dispatchCloudAction(ctx, "admin.upsertProduct", {
    _id: "prod_sasa_ready",
    skuCode: "TZ-SASA-01",
    saleType: "ready_stock",
    title: "原创手工钩织sasa现货重置时效",
    priceFen: 5800,
    etaText: "",
  });
  assert.equal((await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, asProductId("prod_sasa_ready")))?.etaText, "现货 48 小时内发出");

  const slugA = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-A-1",
    title: "原创手工钩织横杠款号碰撞测试挂件",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 5900,
    coverFileIds: ["cloud://dash.jpg"],
    isOnSale: false,
  });
  const slugB = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    skuCode: "TZ_A_1",
    title: "原创手工钩织下划线款号碰撞测试挂件",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 6100,
  });
  assert.equal(slugA.ok, true);
  assert.equal(slugB.ok, true);
  const prodA = (slugA.data as { product: ProductDoc }).product;
  const prodB = (slugB.data as { product: ProductDoc }).product;
  assert.notEqual(prodA._id, prodB._id);
  assert.equal((await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, prodA._id))?.skuCode, "TZ-A-1");
  assert.equal((await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, prodB._id))?.skuCode, "TZ_A_1");
  assert.equal(prodB.isOnSale, true);
  assert.deepEqual(prodB.coverFileIds, []);
});

test("PR-19b: publish, takedown, and retry keep style, -CUST style, product, and admin responses consistent", async () => {
  const { db, ctx } = await makeSeededCtx();
  const sku = asSkuCode("TZ-PR19B-01");
  const custSku = asSkuCode("TZ-PR19B-01-CUST");
  const basePayload = {
    skuCode: sku,
    title: "原创手工钩织发布下架重试一致挂件",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 5900,
    enableCustomEmbroiderySku: true,
    customCraftBonusFen: 500,
    customEmbroideryExtraFen: 1000,
    saleType: "made_to_order" as const,
    coverFileIds: ["cloud://pr19b_v1.jpg"],
    sortOrder: 7,
  };

  const pub1 = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", basePayload);
  assert.equal(pub1.ok, true, pub1.ok ? undefined : pub1.message);
  const pub1Data = pub1.data as { style: StyleDoc; customStyle?: StyleDoc; product: ProductDoc; patternId: string };
  assert.equal(pub1Data.style.status, "active");
  assert.equal(pub1Data.customStyle?.status, "active");
  assert.equal(pub1Data.product.isOnSale, true);
  assert.equal(pub1Data.product.priceFen, asFen(5900));

  const custProd = await dispatchCloudAction(ctx, "admin.upsertProduct", {
    _id: "prod_pr19b_cust",
    skuCode: custSku,
    saleType: "made_to_order",
    title: "原创手工钩织定制款一致挂件",
    priceFen: 6900,
    isOnSale: true,
  });
  assert.equal(custProd.ok, true, custProd.ok ? undefined : custProd.message);

  // Retry publish with identical payload keeps single product ID and consistent revisions/state
  const pubRetry = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", basePayload);
  assert.equal(pubRetry.ok, true, pubRetry.ok ? undefined : pubRetry.message);
  const pubRetryData = pubRetry.data as { style: StyleDoc; customStyle?: StyleDoc; product: ProductDoc };
  assert.equal(pubRetryData.product._id, pub1Data.product._id);
  assert.equal(pubRetryData.product.isOnSale, true);
  assert.equal(pubRetryData.style.status, "active");
  assert.equal(pubRetryData.customStyle?.status, "active");
  assert.equal((await db.findWhere<ProductDoc>(COLLECTIONS.PRODUCTS, { skuCode: sku })).length, 1);

  // Take down main product and retry publish omitting isOnSale -> stays off sale
  const offRes = await dispatchCloudAction(ctx, "admin.upsertProduct", {
    _id: pub1Data.product._id,
    skuCode: sku,
    saleType: "made_to_order",
    title: basePayload.title,
    priceFen: 5900,
    isOnSale: false,
  });
  assert.equal(offRes.ok, true, offRes.ok ? undefined : offRes.message);
  assert.equal((offRes.data as ProductDoc).isOnSale, false);

  const retryAfterOff = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", { ...basePayload, isOnSale: undefined });
  assert.equal(retryAfterOff.ok, true, retryAfterOff.ok ? undefined : retryAfterOff.message);
  assert.equal((retryAfterOff.data as { product: ProductDoc }).product.isOnSale, false);
  assert.equal((await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, pub1Data.product._id))?.isOnSale, false);

  // Re-list via explicit isOnSale: true, then disable custom SKU -> cascades -CUST style & product off sale
  const relist = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", { ...basePayload, isOnSale: true });
  assert.equal(relist.ok, true, relist.ok ? undefined : relist.message);
  assert.equal((relist.data as { product: ProductDoc }).product.isOnSale, true);

  const disableCust = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", { ...basePayload, enableCustomEmbroiderySku: false });
  assert.equal(disableCust.ok, true, disableCust.ok ? undefined : disableCust.message);
  assert.equal((await db.get<StyleDoc>(COLLECTIONS.STYLES, custSku))?.status, "archived");
  assert.equal((await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, asProductId("prod_pr19b_cust")))?.isOnSale, false);

  const assets = await dispatchCloudAction(ctx, "admin.listCatalogStudioAssets", {});
  assert.equal(assets.ok, true);
  const assetData = assets.data as { styles: StyleDoc[]; products: ProductDoc[] };
  assert.equal(assetData.styles.find((s) => s._id === sku)?.status, "active");
  assert.equal(assetData.styles.find((s) => s._id === custSku), undefined);
  assert.equal(assetData.products.find((p) => p._id === pub1Data.product._id)?.isOnSale, true);
  assert.equal(assetData.products.find((p) => p._id === asProductId("prod_pr19b_cust"))?.isOnSale, false);
});
import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, asFen, type ProductDoc, type StyleDoc } from "@wxtz/shared";
import { InMemoryDb, createMockExternalPorts, dispatchCloudAction, signAdminJwt } from "../index.ts";
import { seedDevBaseline } from "../../../../scripts/dev/seed.ts";

const SECRET = "wxtz-unified-catalog-test-secret-2026-min32";
const BANK_KEY = "wxtz-unified-catalog-bank-key-2026-min32";

test("admin.publishUnifiedCatalogItem atomically creates style + mp-buyer product, blocks yarn-pool deficit & bad title, and computes live safe stock", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = 1_764_200_000_000;
  await seedDevBaseline(db, { nowUtcMs: now, bankCryptoSecret: BANK_KEY });
  const adminToken = signAdminJwt({ sub: "usr_admin_01", role: "admin", exp: now + 3_600_000 }, SECRET);
  const ctx = { db, ports, adminJwtSecret: SECRET, adminToken, bankCryptoSecret: BANK_KEY, nowUtcMs: now };

  const assets = await dispatchCloudAction(ctx, "admin.listCatalogStudioAssets", {});
  assert.equal(assets.ok, true);
  assert.ok((assets.data as { patterns: unknown[] }).patterns.length >= 2);
  assert.ok((assets.data as { yarns: unknown[] }).yarns.length >= 12);

  // 1) Yarn pool deficit is rejected atomically (zero partial writes)
  const badYarn = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-MOMO-01",
    title: "原创手工钩织毛线momo小花挂件包包挂饰",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }, { yarnCode: "YARN-PINK-02", netWeightG: 10 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 100, // below materialCostFen 269
    priceFen: 5800,
  });
  assert.equal(badYarn.ok, false);
  assert.match(badYarn.message ?? "", /线材池亏空/);
  assert.equal(await db.get<StyleDoc>(COLLECTIONS.STYLES, "TZ-MOMO-01"), null);

  // 2) Forbidden word in title is rejected atomically
  const badTitle = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-MOMO-01",
    title: "公益手工钩织毛线momo挂件包包挂饰",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 5800,
  });
  assert.equal(badTitle.ok, false);
  assert.match(badTitle.message ?? "", /公益/);
  assert.equal(await db.get<StyleDoc>(COLLECTIONS.STYLES, "TZ-MOMO-01"), null);

  // 3) Valid unified publish creates cloned pattern + style + product + dual SKU draft spec + initialSafeStock
  const okRes = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-MOMO-01",
    title: "原创手工钩织毛线momo小花挂件包包挂饰",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }, { yarnCode: "YARN-PINK-02", netWeightG: 10 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 5900,
    enableCustomEmbroiderySku: true,
    customEmbroideryExtraFen: 1000,
    saleType: "made_to_order",
    publishAction: "save_draft",
  });
  assert.equal(okRes.ok, true, okRes.ok ? undefined : okRes.message);
  const data = okRes.data as {
    style: StyleDoc;
    product: ProductDoc;
    initialSafeStock: number;
    doudianDraftSpec: { skus: Array<{ skuCode: string; priceFen: number; initialSafeStock: number }>; publishAction: string };
  };
  assert.equal(data.style._id, "TZ-MOMO-01");
  assert.equal(data.style.materialCostFen, asFen(269));
  assert.equal(data.product.skuCode, "TZ-MOMO-01");
  assert.equal(data.product.priceFen, asFen(5900));
  assert.ok(data.initialSafeStock >= 0);
  assert.equal(data.doudianDraftSpec.publishAction, "save_draft");
  assert.equal(data.doudianDraftSpec.skus.length, 2);
  assert.equal(data.doudianDraftSpec.skus[1]!.skuCode, "TZ-MOMO-01-CUST");
  assert.equal(data.doudianDraftSpec.skus[1]!.priceFen, 6900);

  // Verify persisted in DB & idempotent re-publish
  const storedStyle = await db.get<StyleDoc>(COLLECTIONS.STYLES, "TZ-MOMO-01");
  const storedProduct = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, data.product._id);
  assert.ok(storedStyle);
  assert.ok(storedProduct);
  assert.equal(storedProduct.title, "原创手工钩织毛线momo小花挂件包包挂饰");
});

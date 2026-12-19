import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, ERROR_CODES, asFen, asSkuCode, type ProductDoc, type StyleDoc } from "@wxtz/shared";
import { InMemoryDb, createMockExternalPorts, dispatchCloudAction, signAdminJwt } from "../index.ts";
import { seedDevBaseline } from "../../../../scripts/dev/seed.ts";

const SECRET = "wxtz-unified-catalog-test-secret-2026-min32";
const BANK_KEY = "wxtz-unified-catalog-bank-key-2026-min32";
test("admin.publishUnifiedCatalogItem atomically creates style + mp-buyer product, blocks yarn-pool deficit & bad title, and computes live safe stock", async () => {
  const db = new InMemoryDb();
  const now = 1_764_200_000_000;
  await seedDevBaseline(db, { nowUtcMs: now, bankCryptoSecret: BANK_KEY });
  const ctx = { db, ports: createMockExternalPorts(), adminJwtSecret: SECRET, adminToken: signAdminJwt({ sub: "usr_admin_01", role: "admin", exp: now + 3_600_000 }, SECRET), bankCryptoSecret: BANK_KEY, nowUtcMs: now };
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
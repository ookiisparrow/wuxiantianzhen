import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  buildDoudianTemplateCloneUrl,
  computeDoudianTitleByteLength,
  computeTaxBrakeSafeStock,
  findForbiddenTitleWords,
  validateDoudianListingDraft,
  type DoudianListingDraftSpec,
} from "../channelPort.ts";

test("Doudian title byte length & compliance forbidden word locks", () => {
  assert.equal(computeDoudianTitleByteLength("手工钩织sasa挂件"), 16); // 6 CJK (12) + 4 ASCII (4) = 16
  assert.equal(computeDoudianTitleByteLength("天真宝宝手工钩织毛线挂件"), 24);
  assert.deepEqual(findForbiddenTitleWords("原创手工毛线钩织小花挂件包包挂饰"), []);
  assert.deepEqual(findForbiddenTitleWords("公益零抽佣全网最低儿童玩具钩织挂件"), ["零抽佣", "公益", "儿童玩具", "全网最低"]);
});

test("validateDoudianListingDraft enforces 15-60 bytes, forbidden words, yarn pool non-deficit & price coverage", () => {
  const validSpec: DoudianListingDraftSpec = {
    skuCode: "TZ-SASA-01",
    templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
    leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
    title: "原创手工钩织毛线sasa挂件包包挂饰",
    mainImagePaths: ["/tmp/a.jpg", "/tmp/b.jpg", "/tmp/c.jpg"],
    detailImagePaths: [],
    shipMode: { kind: "presale", days: 5 },
    skus: [{ skuCode: "TZ-SASA-01", priceFen: 5800, initialSafeStock: 8 }],
    publishAction: "save_draft",
  };
  const ok = validateDoudianListingDraft(validSpec, {
    craftFeeFen: 2800,
    materialCostFen: 269,
    yarnPoolAccrualFen: 400,
    weaverShipShareFen: 300,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.errors.length, 0);

  // Too short title + forbidden word + yarn pool deficit + underpriced SKU
  const bad = validateDoudianListingDraft(
    {
      ...validSpec,
      title: "公益挂件",
      skus: [{ skuCode: "TZ-SASA-01", priceFen: 2000, initialSafeStock: 2 }],
    },
    {
      craftFeeFen: 2800,
      materialCostFen: 500,
      yarnPoolAccrualFen: 400,
      weaverShipShareFen: 300,
    },
  );
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some((e) => e.includes("低于抖店下限")));
  assert.ok(bad.errors.some((e) => e.includes("公益")));
  assert.ok(bad.errors.some((e) => e.includes("线材池亏空")));
  assert.ok(bad.errors.some((e) => e.includes("低于成本底线")));

  const cloneUrl = buildDoudianTemplateCloneUrl("3858030749064233873", "1000005698");
  assert.equal(
    cloneUrl,
    "https://fxg.jinritemai.com/ffa/g/create?copyid=3858030749064233873&cid=1000005698&entrance=copy",
  );
});

test("computeTaxBrakeSafeStock throttles at 80k and hard-stops new craft capacity at 95k while keeping ready stock", () => {
  const normal = computeTaxBrakeSafeStock({
    baseSafeQty: 22,
    readyStockQty: 2,
    currentMonthSalesFen: 5_000_000,
    unitPriceFen: 5800,
  });
  assert.equal(normal.brakeLevel, "normal");
  assert.equal(normal.adjustedSafeQty, 22);

  const throttle = computeTaxBrakeSafeStock({
    baseSafeQty: 22,
    readyStockQty: 2,
    currentMonthSalesFen: 8_750_000, // halfway between 80k and 95k -> 50% of 20 = 10
    unitPriceFen: 5800,
  });
  assert.equal(throttle.brakeLevel, "throttle");
  assert.equal(throttle.craftCapQty, 10);
  assert.equal(throttle.adjustedSafeQty, 12);

  const hardStop = computeTaxBrakeSafeStock({
    baseSafeQty: 22,
    readyStockQty: 2,
    currentMonthSalesFen: 9_500_000,
    unitPriceFen: 5800,
  });
  assert.equal(hardStop.brakeLevel, "hard_stop");
  assert.equal(hardStop.craftCapQty, 0);
  assert.equal(hardStop.adjustedSafeQty, 2);
});

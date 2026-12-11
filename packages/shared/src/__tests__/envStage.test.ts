import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_STAGING_API_URL,
  DEFAULT_STAGING_DOUDIAN_ALLOWLIST,
  DEFAULT_STAGING_ENV_ID,
  ENV_STAGE_META,
  detectTestFixtureContamination,
  inferEnvStageFromUrl,
  loadStagingDoudianAllowlistFromEnv,
  parseEnvStage,
  resolveEnvStageFromEnv,
} from "../index.ts";

test("envStage parses strict stages and resolves from env with staging envId fallback", () => {
  assert.equal(parseEnvStage("local"), "local");
  assert.equal(parseEnvStage(" STAGING "), "staging");
  assert.equal(parseEnvStage("Prod"), "prod");
  assert.equal(parseEnvStage("cloud"), undefined);
  assert.equal(parseEnvStage(null), undefined);

  assert.equal(resolveEnvStageFromEnv({ WXTZ_ENV_STAGE: "staging", NODE_ENV: "production" }), "staging");
  assert.equal(resolveEnvStageFromEnv({ WXTZ_TCB_ENV_ID: DEFAULT_STAGING_ENV_ID, NODE_ENV: "production" }), "staging");
  assert.equal(resolveEnvStageFromEnv({ NODE_ENV: "production" }), "prod");
  assert.equal(resolveEnvStageFromEnv({ NODE_ENV: "development" }), "local");
  assert.equal(resolveEnvStageFromEnv({}, "staging"), "staging");

  assert.equal(ENV_STAGE_META.local.allowsTestSeed, true);
  assert.equal(ENV_STAGE_META.staging.allowsTestSeed, true);
  assert.equal(ENV_STAGE_META.prod.allowsTestSeed, false);
  assert.equal(ENV_STAGE_META.local.liveDoudianWritePolicy, "deny");
  assert.equal(ENV_STAGE_META.staging.liveDoudianWritePolicy, "allowlist");
  assert.equal(ENV_STAGE_META.prod.liveDoudianWritePolicy, "allow_all");
});

test("inferEnvStageFromUrl classifies loopback, staging, and prod endpoints deterministically", () => {
  assert.equal(inferEnvStageFromUrl("http://127.0.0.1:3880/wxtz-api"), "local");
  assert.equal(inferEnvStageFromUrl("http://localhost:3880/wxtz-api"), "local");
  assert.equal(inferEnvStageFromUrl("http://[::1]:3880/wxtz-api"), "local");
  assert.equal(inferEnvStageFromUrl(DEFAULT_STAGING_API_URL), "staging");
  assert.equal(inferEnvStageFromUrl("https://custom-stg.example.com/wxtz-api", { stagingUrls: ["https://custom-stg.example.com/wxtz-api/"] }), "staging");
  assert.equal(inferEnvStageFromUrl("https://wxtz-prod-001.ap-shanghai.app.tcloudbase.com/wxtz-api"), "prod");
  assert.equal(
    inferEnvStageFromUrl("https://gengduomi-d2gx44r3jda1fb1c4.example.com/wxtz-api", { prodUrls: ["https://gengduomi-d2gx44r3jda1fb1c4.example.com/wxtz-api"] }),
    "prod",
  );
});

test("staging allowlist loader and prod contamination detector match known test fixtures only", () => {
  assert.deepEqual(loadStagingDoudianAllowlistFromEnv({}), DEFAULT_STAGING_DOUDIAN_ALLOWLIST);
  assert.ok(DEFAULT_STAGING_DOUDIAN_ALLOWLIST.weaverNos.includes("熊妈妈"));
  assert.ok(DEFAULT_STAGING_DOUDIAN_ALLOWLIST.weaverNos.includes("猫三的小花园"));
  assert.deepEqual(
    loadStagingDoudianAllowlistFromEnv({
      WXTZ_STAGING_DOUDIAN_ALLOW_PRODUCT_IDS: "111, 222",
      WXTZ_STAGING_DOUDIAN_ALLOW_SKU_CODES: "TZ-TEST-99",
      WXTZ_STAGING_DOUDIAN_ALLOW_WEAVER_NOS: "",
    }),
    { productIds: ["111", "222"], skuCodes: ["TZ-TEST-99"], weaverNos: [] },
  );

  const clean = detectTestFixtureContamination({
    weaverIds: ["usr_0mxreal001"],
    weaverNos: ["ZJ26101"],
    skuCodes: ["SKU-001", "TZ-SASA-01"],
    productIds: ["prod_sku_001"],
    reviewerUsernames: ["rev_lin"],
    externalOrderIds: ["6932207874839379916"],
    yarnIds: ["YARN-WHITE-01"],
  });
  assert.deepEqual(clean, []);

  const dirty = detectTestFixtureContamination({
    weaverIds: ["usr_e2e_weaver_zj01", "usr_smoke_weaver_hb"],
    weaverNos: ["ZJ26901"],
    skuCodes: ["TZ-TEST-01", "TZ-SMOKE-01", "TZ-EX-301582"],
    productIds: ["prod_test_ready", "prod_smoke_01"],
    reviewerUsernames: ["rev_e2e_01", "rev_smoke_01"],
    externalOrderIds: ["DY_SMOKE_123", "DY_S4_1_301582"],
    yarnIds: ["YRN-SMK-WHT", "YRN-EX-301582"],
  });
  assert.equal(dirty.length, 14);
});

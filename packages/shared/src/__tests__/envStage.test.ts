import test from "node:test";
import assert from "node:assert/strict";
import * as shared from "../index.ts";
import {
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  DEFAULT_PROD_API_URL,
  DEFAULT_PROD_ENV_ID,
  DEFAULT_TEST_SHOP_SLOT,
  DOUDIAN_SHOP_ROLES,
  ENV_STAGES,
  ENV_STAGE_META,
  WORKSTATION_RUNTIME_MODES,
  detectTestFixtureContamination,
  inferEnvStageFromUrl,
  isAllowedExternalEndpointUrl,
  isLoopbackHostname,
  isPrivateOrTunnelHostname,
  isVerifiedTestShopTarget,
  loadDoudianShopProfilesFromEnv,
  normalizeDoudianPlatformShopId,
  normalizeDoudianShopSlot,
  parseDoudianShopRole,
  parseEnvStage,
  resolveDoudianGoldenTemplate,
  resolveDoudianShopRole,
  resolveEnvStageFromEnv,
  type DoudianShopProfile,
  type WorkstationRuntimeMode,
} from "../index.ts";

test("envStage enforces 2-tier local/prod stages, retires staging exports, and falls back legacy staging strings to local", () => {
  assert.deepEqual(ENV_STAGES, ["local", "prod"]);
  assert.equal("staging" in ENV_STAGE_META, false);
  for (const retired of [
    "DEFAULT_STAGING_ENV_ID",
    "DEFAULT_STAGING_API_URL",
    "DEFAULT_STAGING_DOUDIAN_ALLOWLIST",
    "loadStagingDoudianAllowlistFromEnv",
  ]) {
    assert.equal(retired in shared, false, `${retired} must be retired from @wxtz/shared`);
  }

  assert.equal(parseEnvStage("local"), "local");
  assert.equal(parseEnvStage(" STAGING "), "local");
  assert.equal(parseEnvStage("Prod"), "prod");
  assert.equal(parseEnvStage("cloud"), undefined);
  assert.equal(parseEnvStage(null), undefined);

  assert.equal(resolveEnvStageFromEnv({ WXTZ_ENV_STAGE: "staging", NODE_ENV: "production" }), "local");
  assert.equal(resolveEnvStageFromEnv({ WXTZ_ENV_STAGE: "unknown", NODE_ENV: "production" }), "local");
  assert.equal(resolveEnvStageFromEnv({ WXTZ_TCB_ENV_ID: "wxtz-staging-disabled", NODE_ENV: "production" }), "local");
  assert.equal(resolveEnvStageFromEnv({ WXTZ_TCB_ENV_ID: DEFAULT_PROD_ENV_ID, NODE_ENV: "production" }), "prod");
  assert.equal(resolveEnvStageFromEnv({ NODE_ENV: "production" }), "prod");
  assert.equal(resolveEnvStageFromEnv({ NODE_ENV: "development" }), "local");
  assert.equal(resolveEnvStageFromEnv({}, "prod"), "prod");
  assert.equal(resolveEnvStageFromEnv({}, "local"), "local");

  assert.equal(ENV_STAGE_META.local.allowsTestSeed, true);
  assert.equal(ENV_STAGE_META.prod.allowsTestSeed, false);
  assert.equal(ENV_STAGE_META.local.liveDoudianWritePolicy, "deny");
  assert.equal(ENV_STAGE_META.prod.liveDoudianWritePolicy, "allow_all");
});

test("inferEnvStageFromUrl classifies loopback, legacy staging, and prod endpoints into 2 tiers deterministically", () => {
  assert.equal(inferEnvStageFromUrl("http://127.0.0.1:3880/wxtz-api"), "local");
  assert.equal(inferEnvStageFromUrl("http://localhost:3880/wxtz-api"), "local");
  assert.equal(inferEnvStageFromUrl("http://[::1]:3880/wxtz-api"), "local");
  assert.equal(inferEnvStageFromUrl("https://wxtz-staging-disabled.ap-shanghai.app.tcloudbase.com/wxtz-api"), "local");
  assert.equal(inferEnvStageFromUrl("https://custom-staging.example.com/wxtz-api"), "local");
  assert.equal(inferEnvStageFromUrl(DEFAULT_PROD_API_URL), "prod");
  assert.equal(inferEnvStageFromUrl("https://wxtz-prod-001.ap-shanghai.app.tcloudbase.com/wxtz-api"), "prod");
  assert.equal(
    inferEnvStageFromUrl("https://wxtz-staging-disabled.example.com/wxtz-api", { prodUrls: ["https://wxtz-staging-disabled.example.com/wxtz-api"] }),
    "prod",
  );
});

test("isLoopbackHostname recognizes expanded IPv6 loopback/unspecified forms without widening outbound webhook allowlist", () => {
  for (const host of [
    "localhost",
    "127.0.0.1",
    "::1",
    "0.0.0.0",
    "::",
    "::ffff:127.0.0.1",
    "0:0:0:0:0:0:0:1",
    "[0:0:0:0:0:0:0:1]",
    "0:0:0:0:0:0:0:0",
    "::ffff:0.0.0.0",
    "::ffff:0:0",
  ]) {
    assert.equal(isLoopbackHostname(host), true, `${host} must be loopback`);
    assert.equal(isPrivateOrTunnelHostname(host), true, `${host} must be private/tunnel`);
  }
  assert.equal(isLoopbackHostname("open.feishu.cn"), false);
  assert.equal(isLoopbackHostname("::ffff:8.8.8.8"), false);
  assert.equal(isAllowedExternalEndpointUrl("http://0.0.0.0:8888/hook"), false);
  assert.equal(isAllowedExternalEndpointUrl("http://[::]:8888/hook"), false);
  assert.equal(isAllowedExternalEndpointUrl("http://[0:0:0:0:0:0:0:0]:8888/hook"), false);
  assert.equal(isAllowedExternalEndpointUrl("https://[0:0:0:0:0:0:0:1]/hook"), false);
  assert.equal(isAllowedExternalEndpointUrl("https://[0:0:0:0:0:0:0:0]/hook"), false);
});

test("prod contamination detector matches known test fixtures only", () => {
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

test("ENV-01: parses Doudian shop roles, normalizes slots/platformShopIds, and resolves roles fail-closed", () => {
  assert.deepEqual(DOUDIAN_SHOP_ROLES, ["sim", "test_shop", "prod_shop"]);
  assert.deepEqual(WORKSTATION_RUNTIME_MODES, ["dev_sim", "test_shop", "prod"]);
  const modeCheck: WorkstationRuntimeMode = "test_shop";
  assert.equal(modeCheck, "test_shop");
  assert.equal(DEFAULT_TEST_SHOP_SLOT, "FLEVER");

  assert.equal(parseDoudianShopRole("sim"), "sim");
  assert.equal(parseDoudianShopRole(" TEST_SHOP "), "test_shop");
  assert.equal(parseDoudianShopRole("Prod_Shop"), "prod_shop");
  assert.equal(parseDoudianShopRole("staging"), undefined);
  assert.equal(parseDoudianShopRole(null), undefined);

  assert.equal(normalizeDoudianShopSlot("d1"), "D1");
  assert.equal(normalizeDoudianShopSlot(" flever "), "FLEVER");
  assert.equal(normalizeDoudianShopSlot(""), "D1");
  assert.equal(normalizeDoudianShopSlot("   "), "D1");
  assert.equal(normalizeDoudianShopSlot(undefined), "D1");

  assert.equal(normalizeDoudianPlatformShopId(8880001), "8880001");
  assert.equal(normalizeDoudianPlatformShopId(" 1110001 "), "1110001");
  assert.equal(normalizeDoudianPlatformShopId(0), undefined);
  assert.equal(normalizeDoudianPlatformShopId("0"), undefined);
  assert.equal(normalizeDoudianPlatformShopId("null"), undefined);
  assert.equal(normalizeDoudianPlatformShopId("undefined"), undefined);
  assert.equal(normalizeDoudianPlatformShopId("NaN"), undefined);
  assert.equal(normalizeDoudianPlatformShopId("x".repeat(65)), undefined);

  const profiles: Record<string, DoudianShopProfile> = {
    D1: { logicalShopId: "D1", role: "prod_shop", platformShopId: "1110001" },
    FLEVER: { logicalShopId: "FLEVER", role: "test_shop", platformShopId: "8880001" },
  };
  assert.equal(resolveDoudianShopRole("D1", profiles), "prod_shop");
  assert.equal(resolveDoudianShopRole("flever", profiles), "test_shop");
  assert.equal(resolveDoudianShopRole("UNKNOWN", profiles), "prod_shop");
  assert.equal(resolveDoudianShopRole("FLEVER", undefined), "prod_shop");
  assert.equal(resolveDoudianShopRole("D1", profiles, { doudianOrigin: "http://127.0.0.1:3905" }), "sim");
  assert.equal(
    resolveDoudianShopRole("flever", profiles, { doudianOrigin: "https://fxg.jinritemai.com" }),
    "test_shop",
  );
  assert.equal(
    resolveDoudianShopRole("D1", profiles, { doudianOrigin: "https://fxg.jinritemai.com" }),
    "prod_shop",
  );
});

test("ENV-01: loadDoudianShopProfilesFromEnv merges JSON profiles, legacy bindings, prod IDs, and test-shop vars safely", () => {
  assert.deepEqual(loadDoudianShopProfilesFromEnv({}), {});

  const merged = loadDoudianShopProfilesFromEnv({
    WXTZ_DOUDIAN_SHOP_BINDINGS: JSON.stringify({ d1: "1000001", d2: "2000002", "": "999" }),
    WXTZ_DOUDIAN_SHOP_PROFILES: JSON.stringify({
      D1: { role: "prod_shop", label: "主店 D1", templateProductId: "3858030749064233873" },
      flever: { role: "test_shop", label: "备店 flever" },
    }),
    WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1: "1110001",
    WXTZ_DOUDIAN_TEST_SHOP_ID: "8880001",
    WXTZ_DOUDIAN_TEST_SHOP_SLOT: " flever ",
    WXTZ_DOUDIAN_TEST_TEMPLATE_PRODUCT_ID: "3990001",
    WXTZ_DOUDIAN_TEST_LEAF_CATEGORY_ID: "1000005698",
  });

  assert.deepEqual(merged.D1, {
    logicalShopId: "D1",
    role: "prod_shop",
    platformShopId: "1110001",
    templateProductId: "3858030749064233873",
    label: "主店 D1",
  });
  assert.deepEqual(merged.D2, {
    logicalShopId: "D2",
    role: "prod_shop",
    platformShopId: "2000002",
  });
  assert.deepEqual(merged.FLEVER, {
    logicalShopId: "FLEVER",
    role: "test_shop",
    platformShopId: "8880001",
    templateProductId: "3990001",
    leafCategoryId: "1000005698",
    label: "备店 flever",
  });

  // Array JSON format + default slot FLEVER when WXTZ_DOUDIAN_TEST_SHOP_SLOT is blank
  const fromArray = loadDoudianShopProfilesFromEnv({
    WXTZ_DOUDIAN_SHOP_PROFILES: JSON.stringify([
      { logicalShopId: "d1", role: "invalid_role", platformShopId: 1110001 },
      { logicalShopId: "sim_local", role: "sim", label: "仿真" },
    ]),
    WXTZ_DOUDIAN_TEST_SHOP_SLOT: "   ",
    WXTZ_DOUDIAN_TEST_SHOP_ID: "8880002",
  });
  assert.equal(fromArray.D1?.role, "prod_shop");
  assert.equal(fromArray.D1?.platformShopId, "1110001");
  assert.equal(fromArray.SIM_LOCAL?.role, "sim");
  assert.equal(fromArray.FLEVER?.role, "test_shop");
  assert.equal(fromArray.FLEVER?.platformShopId, "8880002");

  // Guard: WXTZ_DOUDIAN_TEST_SHOP_SLOT cannot downgrade an existing prod_shop slot
  const guarded = loadDoudianShopProfilesFromEnv({
    WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1: "1110001",
    WXTZ_DOUDIAN_TEST_SHOP_SLOT: "D1",
    WXTZ_DOUDIAN_TEST_SHOP_ID: "1110001",
  });
  assert.equal(guarded.D1?.role, "prod_shop");
  assert.equal(guarded.D1?.platformShopId, "1110001");
  assert.equal(
    isVerifiedTestShopTarget({ logicalShopId: "D1", observedShopId: "1110001", profiles: guarded }),
    false,
  );

  // Malformed JSON does not throw and keeps valid scalar env vars intact
  const malformed = loadDoudianShopProfilesFromEnv({
    WXTZ_DOUDIAN_SHOP_BINDINGS: "{bad json",
    WXTZ_DOUDIAN_SHOP_PROFILES: "[bad json",
    WXTZ_DOUDIAN_PLATFORM_SHOP_ID: "1110009",
    WXTZ_DOUDIAN_TEST_SHOP_ID: "8880009",
  });
  assert.equal(malformed.D1?.platformShopId, "1110009");
  assert.equal(malformed.FLEVER?.platformShopId, "8880009");
});

test("ENV-01: isVerifiedTestShopTarget enforces strict test_shop match and blocks prod_shop collisions fail-closed", () => {
  const validProfiles = loadDoudianShopProfilesFromEnv({
    WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1: "1110001",
    WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D2: "2220002",
    WXTZ_DOUDIAN_TEST_SHOP_ID: "8880001",
  });

  assert.equal(
    isVerifiedTestShopTarget({ logicalShopId: "FLEVER", observedShopId: "8880001", profiles: validProfiles }),
    true,
  );
  assert.equal(
    isVerifiedTestShopTarget({ logicalShopId: "flever", observedShopId: 8880001, profiles: validProfiles }),
    true,
  );

  // Unobserved, empty, or mismatched observedShopId -> false
  assert.equal(
    isVerifiedTestShopTarget({ logicalShopId: "FLEVER", observedShopId: undefined, profiles: validProfiles }),
    false,
  );
  assert.equal(
    isVerifiedTestShopTarget({ logicalShopId: "FLEVER", observedShopId: "0", profiles: validProfiles }),
    false,
  );
  assert.equal(
    isVerifiedTestShopTarget({ logicalShopId: "FLEVER", observedShopId: "9999999", profiles: validProfiles }),
    false,
  );
  assert.equal(
    isVerifiedTestShopTarget({ logicalShopId: "FLEVER", observedShopId: "1110001", profiles: validProfiles }),
    false,
  );

  // Non-test_shop slot or missing slot/profiles -> false
  assert.equal(
    isVerifiedTestShopTarget({ logicalShopId: "D1", observedShopId: "1110001", profiles: validProfiles }),
    false,
  );
  assert.equal(
    isVerifiedTestShopTarget({ logicalShopId: "", observedShopId: "8880001", profiles: validProfiles }),
    false,
  );
  assert.equal(
    isVerifiedTestShopTarget({ logicalShopId: "FLEVER", observedShopId: "8880001", profiles: undefined }),
    false,
  );

  // Unbound test_shop (no platformShopId) -> false
  const unboundTest = loadDoudianShopProfilesFromEnv({ WXTZ_DOUDIAN_TEST_SHOP_SLOT: "FLEVER" });
  assert.equal(
    isVerifiedTestShopTarget({ logicalShopId: "FLEVER", observedShopId: "8880001", profiles: unboundTest }),
    false,
  );

  // Collision with prod_shop platformShopId (via profiles or extraProdShopIds) -> false
  const colliding = loadDoudianShopProfilesFromEnv({
    WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1: "1110001",
    WXTZ_DOUDIAN_TEST_SHOP_ID: "1110001",
  });
  assert.equal(
    isVerifiedTestShopTarget({ logicalShopId: "FLEVER", observedShopId: "1110001", profiles: colliding }),
    false,
  );
  assert.equal(
    isVerifiedTestShopTarget({
      logicalShopId: "FLEVER",
      observedShopId: "8880001",
      profiles: validProfiles,
      extraProdShopIds: ["8880001"],
    }),
    false,
  );

  // Duplicate conflicting case keys for same slot -> fail-closed false
  assert.equal(
    isVerifiedTestShopTarget({
      logicalShopId: "FLEVER",
      observedShopId: "8880001",
      profiles: {
        flever: { logicalShopId: "FLEVER", role: "test_shop", platformShopId: "8880001" },
        FLEVER: { logicalShopId: "FLEVER", role: "prod_shop", platformShopId: "8880001" },
      },
    }),
    false,
  );
});

test("ENV-01: resolveDoudianGoldenTemplate prefers shop profile, then fallback config, then default template", () => {
  assert.deepEqual(resolveDoudianGoldenTemplate(), {
    templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
    leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
  });
  assert.deepEqual(
    resolveDoudianGoldenTemplate(
      { templateProductId: "3990001" },
      { templateProductId: "3880001", leafCategoryId: "2000001" },
    ),
    { templateProductId: "3990001", leafCategoryId: "2000001" },
  );
  assert.deepEqual(
    resolveDoudianGoldenTemplate({ templateProductId: "3990001", leafCategoryId: "2000002" }),
    { templateProductId: "3990001", leafCategoryId: "2000002" },
  );
});

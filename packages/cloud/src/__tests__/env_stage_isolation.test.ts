import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ALL_COLLECTION_NAMES, COLLECTIONS, ERROR_CODES,
  asAddressId, asPatternId, asProductId, asSkuCode, asUserId,
  type AddressDoc, type BagStickerDoc, type PatternDoc, type ProductDoc, type StyleDoc, type UserDoc,
} from "@wxtz/shared";
import { InMemoryDb, createCloudEntryMain, createCloudMainHandler, createMockExternalPorts, signAdminJwt } from "../index.ts";
import { seedDevBaseline } from "../../../../scripts/dev/seed.ts";
import { TEST_SECRET, createHarness, makeMockWxCloud } from "./_helpers.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

interface SeedE2eModule {
  assertNonProdTarget: (input?: {
    apiUrl?: string;
    health?: { envStage?: string } | null;
    overview?: { envStage?: string } | null;
    prodEnvId?: string;
    prodApiUrl?: string;
  }) => { ok: boolean; envStage: string };
}

interface TestDbToolModule {
  runTestDbTool: (argv?: string[]) => Promise<{ ok: boolean; results: Array<{ target: string; status: string }> }>;
}

test("main.ts GET /wxtz-api/health reports 2-tier envStage (local/prod) and falls back legacy staging env to local", async () => {
  const cases = [
    {
      name: "local",
      env: { NODE_ENV: "development", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
      expectedStage: "local",
      expectedEnvId: "local-dev",
    },
    {
      name: "legacy staging env stage falls back to local",
      env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "staging", WXTZ_TCB_ENV_ID: "legacy-staging-env", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
      expectedStage: "local",
      expectedEnvId: "legacy-staging-env",
    },
    {
      name: "legacy staging TCB envId falls back to local",
      env: { NODE_ENV: "production", WXTZ_TCB_ENV_ID: "wxtz-staging-disabled", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
      expectedStage: "local",
      expectedEnvId: "wxtz-staging-disabled",
    },
    {
      name: "prod",
      env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "prod", WXTZ_TCB_ENV_ID: "wxtz-prod-001", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
      expectedStage: "prod",
      expectedEnvId: "wxtz-prod-001",
    },
  ] as const;

  for (const tc of cases) {
    const db = new InMemoryDb();
    const handler = createCloudMainHandler({ wxCloud: makeMockWxCloud(db), ports: createMockExternalPorts(), env: tc.env });
    for (const p of ["/health", "/wxtz-api", "/wxtz-api/health"]) {
      const res = await handler({ httpMethod: "GET", path: p });
      assert.equal(res.statusCode, 200, `${tc.name} GET ${p}`);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      assert.deepEqual(body, {
        ok: true,
        service: "wxtz-api",
        envStage: tc.expectedStage,
        envId: tc.expectedEnvId,
        collections: ALL_COLLECTION_NAMES.length,
      });
    }
    const rpcHealth = await handler({ action: "system.health", payload: {} });
    assert.deepEqual(rpcHealth, {
      ok: true,
      data: {
        ok: true,
        service: "wxtz-api",
        envStage: tc.expectedStage,
        envId: tc.expectedEnvId,
        collections: ALL_COLLECTION_NAMES.length,
      },
    });
  }
});

test("admin.overview and admin.systemHealthCheck include 2-tier envStage and envId from request context", async () => {
  const db = new InMemoryDb();
  const handler = createCloudMainHandler({
    wxCloud: makeMockWxCloud(db),
    ports: createMockExternalPorts(),
    env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "staging", WXTZ_TCB_ENV_ID: "legacy-staging-env", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
  });
  const token = signAdminJwt({ sub: "usr_admin_stage_test", role: "admin", exp: Date.now() + 3_600_000 }, TEST_SECRET);

  const ovRes = await handler({
    httpMethod: "POST",
    path: "/wxtz-api",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: "admin.overview", payload: {} }),
  });
  const ovBody = JSON.parse(ovRes.body) as { ok: boolean; data: { envStage?: string; envId?: string } };
  assert.equal(ovBody.ok, true);
  assert.equal(ovBody.data.envStage, "local");
  assert.equal(ovBody.data.envId, "legacy-staging-env");

  const hcRes = await handler({
    httpMethod: "POST",
    path: "/wxtz-api",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: "admin.systemHealthCheck", payload: {} }),
  });
  const hcBody = JSON.parse(hcRes.body) as { ok: boolean; data: { envStage?: string; envId?: string } };
  assert.equal(hcBody.ok, true);
  assert.equal(hcBody.data.envStage, "local");
  assert.equal(hcBody.data.envId, "legacy-staging-env");
});

test("cloudEntry.ts allows __doctor on local (including legacy staging fallback) and blocks __doctor on prod", async () => {
  const db = new InMemoryDb();
  const localEntry = createCloudEntryMain({
    env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "staging", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
    loadWxSdk: async () => makeMockWxCloud(db),
  });
  const localDoc = await localEntry({ action: "__doctor" });
  assert.equal("ok" in localDoc && localDoc.ok, true);
  if ("ok" in localDoc && localDoc.ok) {
    const data = localDoc.data as { ok: boolean; envStage: string; collections: number; catalogOk: boolean };
    assert.deepEqual(data, { ok: true, envStage: "local", collections: ALL_COLLECTION_NAMES.length, catalogOk: true });
  }

  const prodEntry = createCloudEntryMain({
    env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "prod", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
    loadWxSdk: async () => makeMockWxCloud(db),
  });
  const prodDoc = await prodEntry({ action: "__doctor" });
  assert.equal("ok" in prodDoc && prodDoc.ok, false);
  if ("ok" in prodDoc && !prodDoc.ok) assert.equal(prodDoc.code, ERROR_CODES.NOT_FOUND);
});

test("seed-e2e-experiment, testdb-tool, cloud-smoke, and package.json enforce 2-tier isolation and retire staging", async () => {
  const seedMod = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/seed-e2e-experiment.mjs")).href)) as SeedE2eModule & Record<string, unknown>;
  const { assertNonProdTarget } = seedMod;
  const { runTestDbTool } = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/testdb-tool.mjs")).href)) as TestDbToolModule;
  assert.equal("readConfiguredStagingApiUrl" in seedMod, false, "readConfiguredStagingApiUrl must be retired");
  assert.equal(
    assertNonProdTarget({ apiUrl: "http://127.0.0.1:3880/wxtz-api", health: { envStage: "local" }, overview: { envStage: "local" } }).envStage,
    "local",
  );

  assert.throws(
    () => assertNonProdTarget({ apiUrl: "https://example.com/wxtz-api", health: { envStage: "prod" } }),
    /HARD BLOCK.*envStage=prod/,
  );
  assert.throws(
    () => assertNonProdTarget({ apiUrl: "https://example.com/wxtz-api", health: { envStage: "local" }, overview: { envStage: "prod" } }),
    /HARD BLOCK.*envStage=prod/,
  );
  assert.throws(
    () => assertNonProdTarget({ apiUrl: "https://wxtz-prod-real-999.ap-shanghai.app.tcloudbase.com/wxtz-api", prodEnvId: "wxtz-prod-real-999" }),
    /HARD BLOCK.*envId/,
  );
  assert.throws(
    () => assertNonProdTarget({ apiUrl: "https://api.wxtz-prod.example/wxtz-api/", prodApiUrl: "https://api.wxtz-prod.example/wxtz-api" }),
    /HARD BLOCK.*WXTZ_PROD_API_URL/,
  );

  await assert.rejects(() => runTestDbTool(["prepare", "--target=prod"]), /HARD BLOCK/);
  await assert.rejects(() => runTestDbTool(["prepare", "--target=all"]), /HARD BLOCK/);
  await assert.rejects(() => runTestDbTool(["prepare", "--target=staging"]), /staging 已退役|仅支持 --target=local/);
  await assert.rejects(() => runTestDbTool(["check", "--target=staging"]), /Invalid check --target=staging/);

  const seedStaging = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts/seed-e2e-experiment.mjs"), "--target=staging"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.notEqual(seedStaging.status, 0);
  assert.match(seedStaging.stderr, /staging 已退役|仅支持 --target=local/);

  const seedProd = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts/seed-e2e-experiment.mjs"), "--target=prod"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.notEqual(seedProd.status, 0);
  assert.match(seedProd.stderr, /HARD BLOCK/);

  const smokeMissingUrl = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts/cloud-smoke.mjs")], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH ?? "" },
    encoding: "utf8",
  });
  assert.notEqual(smokeMissingUrl.status, 0);
  assert.match(smokeMissingUrl.stderr, /WXTZ_SMOKE_API_URL/);

  const pkgJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  assert.equal("testdb:prepare:staging" in (pkgJson.scripts ?? {}), false, "testdb:prepare:staging script must be retired");

  const mainManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "cloudbaserc.json"), "utf8")) as { envId?: string; functions: Array<{ envVariables?: Record<string, string> }> };
  const prodManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "cloudbaserc.prod.json"), "utf8")) as { envId?: string; functions: Array<{ envVariables?: Record<string, string> }> };
  assert.equal(mainManifest.envId, "cloud1-d8g0zdtwsc86f0ed8");
  assert.equal(prodManifest.envId, "cloud1-d8g0zdtwsc86f0ed8");
  assert.equal(mainManifest.functions[0]?.envVariables?.WXTZ_ENV_STAGE, "prod");
  assert.equal(prodManifest.functions[0]?.envVariables?.WXTZ_ENV_STAGE, "prod");
});

test("seedDevBaseline includes runnable TZ-TEST-01 bound to 3858465159429357869 and synced ZJ26901 weaver", async () => {
  const now = Date.UTC(2026, 10, 30, 6, 0, 0);
  const h = createHarness({ now, extra: { envStage: "local", envId: "local-dev" } });
  await seedDevBaseline(h.db, { nowUtcMs: now, bankCryptoSecret: h.bankKey });

  const pat = await h.db.get<PatternDoc>(COLLECTIONS.PATTERNS, asPatternId("pat_test_01"));
  assert.equal(pat?.skuCode, "TZ-TEST-01");
  assert.equal(pat?.status, "approved");

  const style = await h.db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-TEST-01"));
  assert.equal(style?.doudianProductId, "3858465159429357869");
  assert.equal(style?.autoSyncDoudianStock, false);

  const readyProd = await h.db.get<ProductDoc>(COLLECTIONS.PRODUCTS, asProductId("prod_test_ready"));
  const mtoProd = await h.db.get<ProductDoc>(COLLECTIONS.PRODUCTS, asProductId("prod_test_mto"));
  assert.equal(readyProd?.skuCode, "TZ-TEST-01");
  assert.equal(mtoProd?.skuCode, "TZ-TEST-01");

  const weaver = await h.db.get<UserDoc>(COLLECTIONS.USERS, asUserId("usr_e2e_weaver_zj01"));
  assert.equal(weaver?.weaverNo, "ZJ26901");
  assert.equal(weaver?.pool, "live");
  assert.equal(weaver?.doudianShopId, "D1");
  assert.equal(weaver?.doudianAddrSyncState, "synced");
  assert.equal(weaver?.doudianAddressAlias, "D1-ZJ26901-测试织女甲");
  assert.equal(weaver?.acceptingOrders, true);

  const addr = await h.db.get<AddressDoc>(COLLECTIONS.ADDRESSES, asAddressId("addr_e2e_zj01"));
  assert.equal(addr?.ownerUserId, "usr_e2e_weaver_zj01");

  const stickers = await h.db.find<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, (s) => s.weaverId === "usr_e2e_weaver_zj01");
  assert.equal(stickers.length, 5);

  const plan = await h.admin<Record<string, { totalSafeQty: number }>>("admin.liveSafeStockPlan", { horizonDays: 5 });
  assert.ok((plan["TZ-TEST-01"]?.totalSafeQty ?? 0) > 0, `Expected TZ-TEST-01 safe stock > 0, got ${JSON.stringify(plan["TZ-TEST-01"])}`);
});

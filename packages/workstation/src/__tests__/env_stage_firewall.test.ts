import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import {
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  DEFAULT_PROD_API_URL,
  toOutboundDoudianOrderId,
  type DoudianShopProfile,
  type StockSyncTarget,
} from "@wxtz/shared";
import { loadEffectiveLocators, resolveLocatorsForShop } from "../ariaHealer.ts";
import {
  READ_PAGE_SHOP_ID_EVAL,
  RiskForensicsStore,
  assertLiveDoudianPullAllowed,
  assertLiveDoudianWriteAllowed,
  evaluateShopIdentityGuard,
  type DoudianOutboundReadAction,
  type DoudianOutboundWriteAction,
} from "../ego/riskForensics.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import {
  createFakeEgoBin,
  makeDeltaProbe,
  makeDispatchGroup,
  makeDraftSpec,
  makeMockCloud,
  makeOkCap,
  makeTransport,
  withEngine,
  withTempDir,
  withTestBrowserLock,
  withWorkstationServer,
} from "./_helpers.ts";

interface FleverSandboxPlan {
  dryRun: boolean;
  runtimeMode: string;
  devPort: number;
  workstationPort: number;
  testShopSlot: string;
  testShopId: string;
  templateProductId: string;
  leafCategoryId: string;
  sandboxDir: string;
  childEnv: Record<string, string>;
}

interface DevFleverModule {
  resolveFleverSandboxPlan(opts: {
    env?: Record<string, string | undefined>;
    argv?: string[];
    repoRoot?: string;
  }): FleverSandboxPlan;
}

const LOCAL_DB = "http://127.0.0.1:3880/wxtz-api";
const STAGING_DB = "https://wxtz-staging-disabled.ap-shanghai.app.tcloudbase.com/wxtz-api";
const PROD_DB = "https://wxtz-prod-001.ap-shanghai.app.tcloudbase.com/wxtz-api";
const LIVE_DOUDIAN = "https://fxg.jinritemai.com";
const TWIN_DOUDIAN = "http://127.0.0.1:3905";
const ALL_ACTIONS: readonly DoudianOutboundWriteAction[] = ["dispatch_submit", "cancel_pickup", "stock_update", "product_clone"];

test("2-tier write firewall matrix: local & legacy staging fail closed unless verified test_shop, prod allows prod_shop, Digital Twin allows all", () => {
  for (const action of ALL_ACTIONS) {
    assert.throws(
      () => assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: LOCAL_DB,
        doudianOrigin: LIVE_DOUDIAN,
        action,
        target: { productIds: ["3858465159429357869"], skuCodes: ["TZ-TEST-01"], weaverNos: ["ZJ26901"] },
      }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
    );
    assert.throws(
      () => assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: LOCAL_DB,
        envStage: "prod",
        doudianOrigin: LIVE_DOUDIAN,
        action,
      }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
      "loopback URL must stay local even if envStage claims prod",
    );
    assert.doesNotThrow(() => assertLiveDoudianWriteAllowed({ cloudEndpointUrl: LOCAL_DB, doudianOrigin: TWIN_DOUDIAN, action }));
    assert.doesNotThrow(() => assertLiveDoudianWriteAllowed({ cloudEndpointUrl: STAGING_DB, doudianOrigin: TWIN_DOUDIAN, action }));
    assert.doesNotThrow(() => assertLiveDoudianWriteAllowed({ cloudEndpointUrl: PROD_DB, doudianOrigin: TWIN_DOUDIAN, action }));
    assert.doesNotThrow(() => assertLiveDoudianWriteAllowed({ cloudEndpointUrl: PROD_DB, doudianOrigin: LIVE_DOUDIAN, action }));
    assert.throws(
      () => assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: STAGING_DB,
        doudianOrigin: LIVE_DOUDIAN,
        action,
        target: { productIds: ["3858465159429357869"], skuCodes: ["TZ-TEST-01"], weaverNos: ["ZJ26901"] },
      }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
      `legacy staging URL must fail closed to local without allowlist bypass for ${action}`,
    );
  }

  assert.throws(
    () => assertLiveDoudianWriteAllowed({
      cloudEndpointUrl: "https://custom-pre.example.com/wxtz-api",
      envStage: "local",
      doudianOrigin: LIVE_DOUDIAN,
      action: "dispatch_submit",
      target: { weaverNos: ["ZJ26901"] },
    }),
    /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
  );
  assert.throws(
    () => assertLiveDoudianWriteAllowed({
      cloudEndpointUrl: PROD_DB,
      envStage: "prod",
      sourceCloudEndpointUrl: STAGING_DB,
      sourceEnvStage: "local",
      doudianOrigin: LIVE_DOUDIAN,
      action: "stock_update",
      target: { skuCodes: ["TZ-SASA-01"] },
    }),
    /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
    "mid-run non-prod -> prod flip must stay blocked as local",
  );
});

test("WorkstationAutopilotEngine enforces 2-tier stage & test_shop rules", async (t) => {
  await t.test("safe stock cruise blocks unverified local/legacy-staging writes, allows verified test_shop, and resets stage on endpoint switch", async () => {
    const syncedTargets: StockSyncTarget[][] = [];
    const mixedCloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ dispatch: { douyinHorizonDays: 5 } }),
      "admin.liveSafeStockPlan": () => ({
        "TZ-TEST-01": { readyStock: 2, craftCapacity: 3, totalSafeQty: 5 },
        "TZ-SASA-01": { readyStock: 4, craftCapacity: 6, totalSafeQty: 10 },
      }),
      "admin.overview": () => ({ currentMonthSalesFen: 0, envStage: "local" }),
      "admin.listCatalogStudioAssets": () => ({
        styles: [
          { _id: "TZ-TEST-01", doudianProductId: "3858465159429357869", autoSyncDoudianStock: true },
          { _id: "TZ-SASA-01", doudianProductId: "3858030749064233873", autoSyncDoudianStock: true },
        ],
        products: [
          { skuCode: "TZ-TEST-01", priceFen: 5800 },
          { skuCode: "TZ-SASA-01", priceFen: 5800 },
        ],
      }),
    });
    await withEngine({
      cloud: mixedCloud,
      doudianOrigin: LIVE_DOUDIAN,
      shopProfiles: FLEVER_PROFILES,
      initialConfig: { cloudEndpointUrl: STAGING_DB, cloudAdminToken: "tok", doudianShopId: "D1" },
      adapterOverrides: {
        async syncProductSafeStocks(targets: StockSyncTarget[]) {
          syncedTargets.push(targets);
          return { driver: "ego_cdp", updated: targets.length, skippedAligned: 0, readbackMismatches: [], details: [] };
        },
      },
    }, async ({ engine }) => {
      assert.equal(engine.getSnapshot().cloudEnvStage, "local");
      await assert.rejects(() => engine.runSafeStockCruise(), /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/);
      assert.equal(syncedTargets.length, 0);

      engine.updateConfig({ cloudEndpointUrl: PROD_DB });
      assert.equal(engine.getSnapshot().cloudEnvStage, "prod");
      engine.updateConfig({ cloudEndpointUrl: LOCAL_DB });
      assert.equal(engine.getSnapshot().cloudEnvStage, "local");
    });

    await withEngine({
      cloud: mixedCloud,
      doudianOrigin: LIVE_DOUDIAN,
      shopProfiles: FLEVER_PROFILES,
      initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", doudianShopId: "FLEVER" },
      adapterOverrides: {
        async syncProductSafeStocks(targets: StockSyncTarget[]) {
          syncedTargets.push(targets);
          return { driver: "ego_cdp", updated: targets.length, skippedAligned: 0, readbackMismatches: [], details: [] };
        },
      },
    }, async ({ engine, egoDriver }) => {
      const f = new RiskForensicsStore({ incidentsDir: null });
      f.recordObservedShopId("900012345");
      egoDriver.setForensics(f);
      const res = await engine.runSafeStockCruise();
      assert.equal(res.updated, 2);
      assert.deepEqual(syncedTargets.map((batch) => batch.map((item) => item.skuCode)), [["TZ-TEST-01", "TZ-SASA-01"]]);
    });
  });

  await t.test("createProductFromTemplate on local blocks prod_shop and allows verified test_shop", async () => {
    const clonedSkus: string[] = [];
    await withEngine({
      doudianOrigin: LIVE_DOUDIAN,
      shopProfiles: FLEVER_PROFILES,
      initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", doudianShopId: "D1" },
      adapterOverrides: {
        async createProductFromTemplate(spec: { skuCode: string }) {
          clonedSkus.push(spec.skuCode);
          return { ok: true, driver: "ego_cdp", mode: "SaveDraft" };
        },
      },
    }, async ({ engine }) => {
      await assert.rejects(() => engine.createProductFromTemplate(makeDraftSpec("TZ-TEST-01")), /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/);
      assert.equal(clonedSkus.length, 0);
    });

    await withEngine({
      doudianOrigin: LIVE_DOUDIAN,
      shopProfiles: FLEVER_PROFILES,
      initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", doudianShopId: "FLEVER" },
      adapterOverrides: {
        async createProductFromTemplate(spec: { skuCode: string }) {
          clonedSkus.push(spec.skuCode);
          return { ok: true, driver: "ego_cdp", mode: "SaveDraft" };
        },
      },
    }, async ({ engine, egoDriver }) => {
      const f = new RiskForensicsStore({ incidentsDir: null });
      f.recordObservedShopId("900012345");
      egoDriver.setForensics(f);
      const ok = await engine.createProductFromTemplate(makeDraftSpec("TZ-SASA-01"));
      assert.equal(ok.ok, true);
      assert.deepEqual(clonedSkus, ["TZ-SASA-01"]);
    });
  });

  await t.test("executeDispatchWave on local blocks prod_shop/unverified shop and allows verified test_shop", async () => {
    let dispatchCalls = 0;
    await withEngine({
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups: [makeDispatchGroup({ weaverId: "usr_w_test", weaverNo: "ZJ26901" })] }),
      }),
      doudianOrigin: LIVE_DOUDIAN,
      shopProfiles: FLEVER_PROFILES,
      initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto", doudianShopId: "D1" },
      adapterOverrides: {
        async executeDispatchWave() {
          dispatchCalls++;
          return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
      },
    }, async ({ engine }) => {
      await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/);
      assert.equal(dispatchCalls, 0);
    });

    await withEngine({
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups: [makeDispatchGroup({ weaverId: "usr_w_test", weaverNo: "ZJ26901" })] }),
      }),
      doudianOrigin: LIVE_DOUDIAN,
      shopProfiles: FLEVER_PROFILES,
      initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto", doudianShopId: "FLEVER" },
      adapterOverrides: {
        async executeDispatchWave() {
          dispatchCalls++;
          return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
      },
    }, async ({ engine, egoDriver }) => {
      const f = new RiskForensicsStore({ incidentsDir: null });
      f.recordObservedShopId("900012345");
      egoDriver.setForensics(f);
      const okRes = await engine.executeDispatchWave({ mode: "full_auto" });
      assert.equal(okRes.dispatchedWeavers, 1);
      assert.equal(dispatchCalls, 1);
    });

    await withEngine({
      cloud: makeMockCloud({ "admin.listDoudianDispatchQueue": () => ({ groups: [] }) }),
      doudianOrigin: LIVE_DOUDIAN,
      shopProfiles: FLEVER_PROFILES,
      initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto", doudianShopId: "FLEVER", autoSkipBadAddress: false },
      adapterOverrides: {
        async executeDispatchWave() {
          return { driver: "ego_cdp", dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 0, details: [] };
        },
      },
    }, async ({ engine, egoDriver }) => {
      const f = new RiskForensicsStore({ incidentsDir: null });
      f.recordObservedShopId("900012345");
      egoDriver.setForensics(f);
      const emptyRes = await engine.executeDispatchWave({ mode: "full_auto" });
      assert.equal(emptyRes.dispatchedWeavers, 0);
    });
  });

  await t.test("mid-run local/legacy-staging to prod flip during executeDispatchWave stays blocked", async () => {
    let flippedDispatchCalls = 0;
    let engFlipRef: { updateConfig: (p: { cloudEndpointUrl: string }) => unknown } | undefined;
    await withEngine({
      cloud: makeMockCloud({
        "admin.overview": () => {
          engFlipRef?.updateConfig({ cloudEndpointUrl: PROD_DB });
          return { envStage: "local" };
        },
        "admin.listDoudianDispatchQueue": () => ({
          groups: [makeDispatchGroup({ weaverId: "usr_w_formal", weaverNo: "ZJ26108" })],
        }),
      }),
      doudianOrigin: LIVE_DOUDIAN,
      initialConfig: { cloudEndpointUrl: STAGING_DB, cloudAdminToken: "tok", autopilotMode: "full_auto" },
      adapterOverrides: {
        async executeDispatchWave() {
          flippedDispatchCalls++;
          return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
      },
    }, async ({ engine }) => {
      engFlipRef = engine;
      await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB|CLOUD_ENDPOINT_CHANGED_MID_RUN/);
      assert.equal(flippedDispatchCalls, 0);
    });
  });

  await t.test("auto-cancel unpicked refunds on local blocks prod_shop and cancels on verified test_shop", async () => {
    const cancelledOids: string[] = [];
    const confirmedPkgIds: string[] = [];
    const cancelCloud = makeMockCloud({
      "admin.overview": () => ({
        envStage: "local",
        aftersaleCases: [
          { packageId: "pkg_test_1", doudianShopId: "FLEVER", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["6941000000000000202"], trackingNo: "YD202", weaverNo: "ZJ26901" },
        ],
      }),
      "admin.confirmDouyinPickupCancelled": (p) => {
        confirmedPkgIds.push(String(p.packageId ?? ""));
        return { ok: true };
      },
    });
    const cancelTransport = {
      async capturePassiveJson({ pageUrl }: { pageUrl: string }) { return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] }; },
      async executeCloneListing() { throw new Error("unused"); },
      async executeStockDrawerUpdate() { throw new Error("unused"); },
      async executeOnlinePostGroup() { throw new Error("unused"); },
      async executeAddressModalPrefill() { throw new Error("unused"); },
      async cancelOnlinePostPickup({ externalOrderId }: { externalOrderId: string }) {
        cancelledOids.push(externalOrderId);
        return { outcome: "cancelled" as const, detail: "ok" };
      },
    };
    await withEngine({
      cloud: makeMockCloud({
        "admin.overview": () => ({
          envStage: "local",
          aftersaleCases: [
            { packageId: "pkg_prod_1", doudianShopId: "D1", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["6941000000000000101"], trackingNo: "YD101", weaverNo: "ZJ26108" },
          ],
        }),
        "admin.confirmDouyinPickupCancelled": (p) => {
          confirmedPkgIds.push(String(p.packageId ?? ""));
          return { ok: true };
        },
      }),
      doudianOrigin: LIVE_DOUDIAN,
      shopProfiles: FLEVER_PROFILES,
      initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", doudianShopId: "D1", syncMode: "page_json", autoCancelUnpickedRefunds: true },
      transport: cancelTransport,
      adapterOverrides: {
        async pullOrdersAndAftersales() {
          return { highRiskMakingRefunds: [], captureMetrics: {}, committedSummary: { cancelPickupPendingPackageIds: ["pkg_prod_1"] } };
        },
      },
    }, async ({ engine }) => {
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.deepEqual(cancelledOids, []);
      assert.deepEqual(confirmedPkgIds, []);
      assert.equal(
        engine.getSnapshot().recentLogs.some((l) => /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/.test(l.text)),
        true,
        "prod_shop auto-cancel on local must log LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB",
      );
    });

    await withEngine({
      cloud: cancelCloud,
      doudianOrigin: LIVE_DOUDIAN,
      shopProfiles: FLEVER_PROFILES,
      initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", doudianShopId: "FLEVER", syncMode: "page_json", autoCancelUnpickedRefunds: true },
      transport: cancelTransport,
      adapterOverrides: {
        async pullOrdersAndAftersales() {
          return { highRiskMakingRefunds: [], captureMetrics: {}, committedSummary: { cancelPickupPendingPackageIds: ["pkg_test_1"] } };
        },
      },
    }, async ({ engine, egoDriver }) => {
      const f = new RiskForensicsStore({ incidentsDir: null });
      f.recordObservedShopId("900012345");
      egoDriver.setForensics(f);
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.deepEqual(cancelledOids, ["6941000000000000202"]);
      assert.deepEqual(confirmedPkgIds, ["pkg_test_1"]);
    });
  });
});

test("createEgoCliTransport blocks unverified local/legacy-staging writes before spawning ego-browser and allows verified test_shop", async () => {
  await withTempDir("wxtz-stage-ego-", async (tmpDir) => {
    const spawnLog = path.join(tmpDir, "spawns.log");
    const fakeBin = createFakeEgoBin(tmpDir, "ego-browser", `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(spawnLog)}, "spawned\\n");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => {
  const out = (s.match(/[^"'\\s]*wxtz-ego-res-[^"'\\s]*\\.json/) || [])[0];
  if (out) fs.writeFileSync(out, JSON.stringify({ outcome: "cancelled", detail: "ok" }));
});
`);
    let logicalShopId = "D1";
    let observedShopId: string | undefined;
    const transport = createEgoCliTransport({
      egoBinPath: fakeBin,
      persistentSession: false,
      doudianOrigin: LIVE_DOUDIAN,
      getCloudEndpointUrl: () => STAGING_DB,
      getCloudEnvStage: () => "local",
      getLogicalShopId: () => logicalShopId,
      getShopProfiles: () => FLEVER_PROFILES,
      getObservedShopId: () => observedShopId,
    });

    await assert.rejects(
      () => withTestBrowserLock((lockToken) => transport.executeStockDrawerUpdate({ skuCode: "TZ-TEST-01", productId: "3858465159429357869", targetStock: 5, locators: {} as never, lockToken })),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
    );
    await assert.rejects(
      () => withTestBrowserLock((lockToken) => transport.executeDirectStockUpdate!({
        productId: "3858465159429357869", skuId: "sku1", skuCode: "TZ-TEST-01",
        specDetailIds: "", stepStockNum: 1, currentStock: 2, targetStock: 5, reqToken: "tok", lockToken,
      })),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
    );
    await assert.rejects(
      () => withTestBrowserLock((lockToken) => transport.executeCloneListing({ cloneUrl: "https://fxg.jinritemai.com/ffa/g/create", spec: makeDraftSpec("TZ-TEST-01"), locators: {} as never, lockToken })),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
    );
    await assert.rejects(
      () => withTestBrowserLock((lockToken) => transport.executeOnlinePostGroup({
        input: {
          weaverId: "usr_w1", weaverNo: "ZJ26901", doudianAddressAlias: "D1-ZJ26901", targetOrderIds: [toOutboundDoudianOrderId("6948123456789012345")],
          primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", maxFreightFen: 600, knownRefundedOrderIds: [], mode: "full_auto",
        },
        locators: {} as never,
        lockToken,
      })),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
    );
    await assert.rejects(
      () => withTestBrowserLock((lockToken) => transport.cancelOnlinePostPickup!({ externalOrderId: toOutboundDoudianOrderId("6948123456789012345"), weaverNo: "ZJ26901", locators: {} as never, lockToken })),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
    );
    assert.equal(fs.existsSync(spawnLog), false, "blocked local writes must NEVER spawn ego-browser");

    logicalShopId = "FLEVER";
    observedShopId = "900012345";
    const allowedCancel = await withTestBrowserLock((lockToken) => transport.cancelOnlinePostPickup!({ externalOrderId: toOutboundDoudianOrderId("6948123456789012345"), weaverNo: "ZJ26901", locators: {} as never, lockToken }));
    assert.equal(allowedCancel.outcome, "cancelled");
    assert.equal(fs.readFileSync(spawnLog, "utf8").trim(), "spawned");
  });
});

const FLEVER_PROFILES: Readonly<Record<string, DoudianShopProfile>> = {
  D1: { logicalShopId: "D1", role: "prod_shop", platformShopId: "1110001", label: "主店 D1" },
  FLEVER: {
    logicalShopId: "FLEVER",
    role: "test_shop",
    platformShopId: "900012345",
    templateProductId: "88880001",
    leafCategoryId: "20000088",
    label: "flever 备店",
  },
};

test("ENV-02: precision shop firewall allows verified test_shop on local, blocks prod_shop/unverified/collisions, and blocks test_shop on prod", () => {
  const readActions: readonly DoudianOutboundReadAction[] = ["pull_orders", "reconcile_parcels", "export_report"];
  const writeActions: readonly DoudianOutboundWriteAction[] = [...ALL_ACTIONS, "address_sync"];

  for (const action of readActions) {
    assert.doesNotThrow(() =>
      assertLiveDoudianPullAllowed({
        cloudEndpointUrl: LOCAL_DB, doudianOrigin: LIVE_DOUDIAN, action,
        logicalShopId: "FLEVER", observedShopId: "900012345", shopProfiles: FLEVER_PROFILES,
      }),
    );
    assert.throws(
      () => assertLiveDoudianPullAllowed({
        cloudEndpointUrl: LOCAL_DB, doudianOrigin: LIVE_DOUDIAN, action,
        logicalShopId: "FLEVER", shopProfiles: FLEVER_PROFILES,
      }),
      /LIVE_DOUDIAN_PULL_BLOCKED_ON_LOCAL_DB/,
      `unverified test_shop pull (${action}) must Fail-Closed`,
    );
    assert.throws(
      () => assertLiveDoudianPullAllowed({
        cloudEndpointUrl: LOCAL_DB, doudianOrigin: LIVE_DOUDIAN, action,
        logicalShopId: "FLEVER", observedShopId: "1110001", shopProfiles: FLEVER_PROFILES,
      }),
      /LIVE_DOUDIAN_PULL_BLOCKED_ON_LOCAL_DB/,
      `mismatched prod shop_id pull (${action}) must Fail-Closed`,
    );
    assert.throws(
      () => assertLiveDoudianPullAllowed({
        cloudEndpointUrl: LOCAL_DB, doudianOrigin: LIVE_DOUDIAN, action,
        logicalShopId: "D1", observedShopId: "1110001", shopProfiles: FLEVER_PROFILES,
      }),
      /LIVE_DOUDIAN_PULL_BLOCKED_ON_LOCAL_DB/,
      `prod_shop pull (${action}) on local must stay blocked`,
    );
    assert.throws(
      () => assertLiveDoudianPullAllowed({
        cloudEndpointUrl: PROD_DB, doudianOrigin: LIVE_DOUDIAN, action,
        logicalShopId: "FLEVER", observedShopId: "900012345", shopProfiles: FLEVER_PROFILES,
      }),
      /SHOP_MISMATCH/,
      `prod DB must block logical test_shop pull (${action})`,
    );
    assert.throws(
      () => assertLiveDoudianPullAllowed({
        cloudEndpointUrl: PROD_DB, doudianOrigin: LIVE_DOUDIAN, action,
        logicalShopId: "D1", observedShopId: "900012345", shopProfiles: FLEVER_PROFILES,
      }),
      /SHOP_MISMATCH/,
      `prod DB must block browser observed test_shop pull (${action})`,
    );
  }

  for (const action of writeActions) {
    assert.doesNotThrow(() =>
      assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: LOCAL_DB, doudianOrigin: LIVE_DOUDIAN, action,
        logicalShopId: "FLEVER", observedShopId: "900012345", shopProfiles: FLEVER_PROFILES,
      }),
    );
    assert.throws(
      () => assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: LOCAL_DB, doudianOrigin: LIVE_DOUDIAN, action,
        logicalShopId: "FLEVER", observedShopId: "900012345",
        shopProfiles: { ...FLEVER_PROFILES, FLEVER: { ...FLEVER_PROFILES.FLEVER!, platformShopId: "1110001" } },
      }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
      `colliding test_shop == prod_shop write (${action}) must Fail-Closed`,
    );
    assert.throws(
      () => assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: LOCAL_DB, doudianOrigin: LIVE_DOUDIAN, action,
        logicalShopId: "FLEVER", observedShopId: "900012345",
        shopProfiles: { FLEVER: FLEVER_PROFILES.FLEVER! },
        shopBindings: { D1: "900012345" },
      }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
      `persisted prod shopBinding collision (${action}) must Fail-Closed`,
    );
    assert.throws(
      () => assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: PROD_DB, doudianOrigin: LIVE_DOUDIAN, action,
        logicalShopId: "FLEVER", shopProfiles: FLEVER_PROFILES,
      }),
      /SHOP_MISMATCH/,
      `prod DB must block logical test_shop write (${action})`,
    );
    assert.throws(
      () => assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: PROD_DB, doudianOrigin: LIVE_DOUDIAN, action,
        logicalShopId: "D1", observedShopId: "900012345", shopProfiles: FLEVER_PROFILES,
      }),
      /SHOP_MISMATCH/,
      `prod DB must block observed test_shop write (${action})`,
    );
  }

  assert.equal(
    evaluateShopIdentityGuard({ logicalShopId: "FLEVER", bindings: {}, contextLabel: "测试", envStage: "prod", shopProfiles: FLEVER_PROFILES }).ok,
    false,
  );
  assert.equal(
    evaluateShopIdentityGuard({ logicalShopId: "D1", observedShopId: "900012345", bindings: {}, contextLabel: "测试", envStage: "prod", shopProfiles: FLEVER_PROFILES }).ok,
    false,
  );
  const emptyLabelSlot = evaluateShopIdentityGuard({
    logicalShopId: "FLEVER", bindings: {}, contextLabel: "", envStage: "prod", shopProfiles: FLEVER_PROFILES,
  });
  assert.equal(emptyLabelSlot.ok, false);
  if (!emptyLabelSlot.ok) {
    assert.equal(emptyLabelSlot.code, "SHOP_MISMATCH");
    assert.match(emptyLabelSlot.message, /^SHOP_MISMATCH: 检测到线上正式库（prod）配置了测试备店 FLEVER/);
    assert.doesNotMatch(emptyLabelSlot.message, /undefined/);
  }
  const emptyLabelObserved = evaluateShopIdentityGuard({
    logicalShopId: "D1", observedShopId: "900012345", bindings: {}, contextLabel: "", envStage: "prod", shopProfiles: FLEVER_PROFILES,
  });
  assert.equal(emptyLabelObserved.ok, false);
  if (!emptyLabelObserved.ok) {
    assert.equal(emptyLabelObserved.code, "SHOP_MISMATCH");
    assert.match(emptyLabelObserved.message, /^SHOP_MISMATCH: 检测到线上正式库（prod）连接的浏览器页面 shop_id=900012345 属于已登记测试备店 FLEVER/);
    assert.doesNotMatch(emptyLabelObserved.message, /undefined/);
  }
  const unboundTest = evaluateShopIdentityGuard({
    logicalShopId: "FLEVER", observedShopId: "900012345", bindings: {}, contextLabel: "测试", envStage: "local",
    shopProfiles: { FLEVER: { logicalShopId: "FLEVER", role: "test_shop" } },
  });
  assert.equal(unboundTest.ok, false, "unbound test_shop must never auto-learn");
  const verifiedTest = evaluateShopIdentityGuard({
    logicalShopId: "FLEVER", observedShopId: "900012345", bindings: {}, contextLabel: "测试", envStage: "local",
    shopProfiles: FLEVER_PROFILES,
  });
  assert.deepEqual(verifiedTest, { ok: true });
});

test("ENV-02: egoScriptRunner requires observedShopId before local test_shop reads/writes, allows probe first, and blocks on mismatch", async () => {
  await withTempDir("wxtz-env02-ego-", async (tmpDir) => {
    const spawnLog = path.join(tmpDir, "spawns.log");
    const fakeBin = createFakeEgoBin(tmpDir, "ego-browser", `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(spawnLog)}, "spawned\\n");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => {
  const out = (s.match(/[^"'\\s]*wxtz-ego-res-[^"'\\s]*\\.json/) || [])[0];
  if (out) fs.writeFileSync(out, JSON.stringify({ outcome: "cancelled", detail: "ok", _forensics: { observedShopId: "900012345" } }));
});
`);
    const forensics = new RiskForensicsStore({ incidentsDir: null });
    const transport = createEgoCliTransport({
      egoBinPath: fakeBin,
      persistentSession: false,
      doudianOrigin: LIVE_DOUDIAN,
      forensics,
      getCloudEndpointUrl: () => LOCAL_DB,
      getCloudEnvStage: () => "local",
      getLogicalShopId: () => "FLEVER",
      getShopProfiles: () => FLEVER_PROFILES,
    });

    await assert.rejects(
      () => withTestBrowserLock((lockToken) => transport.cancelOnlinePostPickup!({
        externalOrderId: toOutboundDoudianOrderId("6948123456789012345"), weaverNo: "ZJ26108", locators: {} as never, lockToken,
      })),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
      "must block write before observedShopId is verified",
    );
    await assert.rejects(
      () => transport.capturePassiveJson({ pageUrl: `${LIVE_DOUDIAN}/ffa/morder/order/list`, urlPatterns: ["/api/order/searchlist"], directFetchKind: "orderList" }),
      /LIVE_DOUDIAN_PULL_BLOCKED_ON_LOCAL_DB/,
      "must block orderList pull before observedShopId is verified",
    );
    assert.equal(fs.existsSync(spawnLog), false, "blocked pre-probe calls must never spawn ego-browser");

    forensics.recordObservedShopId("900012345");
    const okCancel = await withTestBrowserLock((lockToken) => transport.cancelOnlinePostPickup!({
      externalOrderId: toOutboundDoudianOrderId("6948123456789012345"), weaverNo: "ZJ26108", locators: {} as never, lockToken,
    }));
    assert.equal(okCancel.outcome, "cancelled");
    assert.equal(fs.readFileSync(spawnLog, "utf8").trim(), "spawned");

    forensics.recordObservedShopId("1110001");
    await assert.rejects(
      () => withTestBrowserLock((lockToken) => transport.cancelOnlinePostPickup!({
        externalOrderId: toOutboundDoudianOrderId("6948123456789012345"), weaverNo: "ZJ26108", locators: {} as never, lockToken,
      })),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
      "switching browser to prod shop D1 must immediately block local writes",
    );
  });
});

test("ENV-02: engine & HTTP status expose runtimeMode, activeShopProfile, per-shop golden template, and prod/test_shop guards", async () => {
  const locatorsForFlever = resolveLocatorsForShop(loadEffectiveLocators(), FLEVER_PROFILES.FLEVER);
  assert.equal(locatorsForFlever.goldenTemplate.templateProductId, "88880001");
  assert.equal(locatorsForFlever.goldenTemplate.leafCategoryId, "20000088");

  let observedFromBrowser = "900012345";
  const clonedSpecs: Array<{ templateProductId: string; leafCategoryId: string; skuCode: string }> = [];
  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" } }),
    "admin.overview": () => ({ envStage: "local", currentMonthSalesFen: 0, aftersaleCases: [] }),
    "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 }),
    "admin.bindStyleDoudianProduct": () => ({ ok: true }),
    "admin.listDoudianDispatchQueue": () => ({ groups: [makeDispatchGroup({ weaverNo: "ZJ26108" })] }),
  });

  await withWorkstationServer(
    {
      statePath: null,
      queuePath: null,
      dispatchCheckpointPath: null,
      doudianOrigin: LIVE_DOUDIAN,
      shopProfiles: FLEVER_PROFILES,
      cloudClient: cloud,
      initialConfig: {
        doudianShopId: "FLEVER",
        cloudEndpointUrl: LOCAL_DB,
        cloudAdminToken: "tok_local",
        autopilotMode: "full_auto",
        enableAutoStockCruise: false,
      },
      transport: makeTransport({
        async runDeltaProbe() {
          return makeDeltaProbe({ ok: true, stockUpOrders: 0, observedShopId: observedFromBrowser });
        },
        async capturePassiveJson(p) {
          if (p.directFetchKind === "orderList") return makeOkCap(`${LIVE_DOUDIAN}/api/order/searchlist?shop_id=${observedFromBrowser}`, { code: 0, total: 0, data: [] });
          if (p.directFetchKind === "aftersaleList") return makeOkCap(`${LIVE_DOUDIAN}/after_sale/pc/list?shop_id=${observedFromBrowser}`, { code: 0, data: { total: 0, items: [] } });
          if (p.directFetchKind === "parcelCenter") return makeOkCap(`${LIVE_DOUDIAN}/shopuser/power/getPackageList?shop_id=${observedFromBrowser}`, { code: 0, data: { total: 0, list: [] } });
          if (p.directFetchKind === "shippingBill") return makeOkCap(`${LIVE_DOUDIAN}/shopuser/bill?shop_id=${observedFromBrowser}`, { code: 0, data: { total: 0, list: [] } });
          return makeOkCap(`${LIVE_DOUDIAN}/ok?shop_id=${observedFromBrowser}`, { code: 0, data: {} });
        },
        async executeCloneListing({ spec }) {
          clonedSpecs.push({ templateProductId: spec.templateProductId, leafCategoryId: spec.leafCategoryId, skuCode: spec.skuCode });
          return {
            ok: true,
            mode: "SaveDraft",
            productId: "999888777",
            readback: {
              title: spec.title,
              skuCodes: spec.skus.map((s) => s.skuCode),
              pricesFen: spec.skus.map((s) => s.priceFen),
              stocks: spec.skus.map((s) => s.initialSafeStock),
              shipModeKind: spec.shipMode.kind,
              presaleDays: spec.shipMode.kind === "presale" ? spec.shipMode.days : null,
            },
            checkPassed: true,
            checkMessages: [],
          };
        },
      }),
    },
    async ({ ws, req }) => {
      const stRes = await req("/api/workstation/status");
      assert.equal(stRes.status, 200);
      const stJson = (await stRes.json()) as {
        data: {
          cloudEnvStage: string;
          runtimeMode: string;
          activeShopProfile: { logicalShopId: string; role: string; label: string; platformShopIdBound: boolean; templateProductId: string; leafCategoryId: string };
          config: { templateProductId: string; leafCategoryId: string };
        };
      };
      assert.equal(stJson.data.cloudEnvStage, "local");
      assert.equal(stJson.data.runtimeMode, "test_shop");
      assert.deepEqual(stJson.data.activeShopProfile, {
        logicalShopId: "FLEVER",
        role: "test_shop",
        label: "flever 备店",
        platformShopIdBound: true,
        templateProductId: "88880001",
        leafCategoryId: "20000088",
      });
      assert.equal(stJson.data.config.templateProductId, "88880001");
      assert.equal(stJson.data.config.leafCategoryId, "20000088");

      const pullRes = await ws.engine.runOrdersAndStockCruise({ pullOnly: true, forceFull: true });
      assert.equal(pullRes.orders.ordersCount, 0);

      const createRes = await req("/api/workstation/create-product", {
        method: "POST",
        body: {
          spec: makeDraftSpec("TZ-FLEVER-01", {
            templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
            leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
          }),
        },
      });
      assert.equal(createRes.status, 200);
      assert.deepEqual(clonedSpecs, [{ templateProductId: "88880001", leafCategoryId: "20000088", skuCode: "TZ-FLEVER-01" }]);

      observedFromBrowser = "1110001";
      ws.egoDriver.clearObservedShopId();
      await assert.rejects(() => ws.engine.runOrdersAndStockCruise({ pullOnly: true, forceFull: true }), /SHOP_MISMATCH/);

      ws.engine.updateConfig({ doudianShopId: "D1", cloudEndpointUrl: PROD_DB });
      assert.equal(ws.engine.getSnapshot().runtimeMode, "prod");
      assert.equal(ws.engine.getSnapshot().activeShopProfile.role, "prod_shop");
      const badCfg = await req("/api/workstation/config", { method: "POST", body: { doudianShopId: "FLEVER" } });
      assert.equal(badCfg.status, 409);
      const badCfgJson = (await badCfg.json()) as { code?: string };
      assert.equal(badCfgJson.code, "SHOP_MISMATCH");

      // #136: endpoint-only PATCH changing cloudEndpointUrl -> prod while on test_shop must also return 409 SHOP_MISMATCH
      ws.engine.updateConfig({ doudianShopId: "FLEVER", cloudEndpointUrl: LOCAL_DB, prodEndpointLocked: false });
      const epOnlyFromLocal = await req("/api/workstation/config", { method: "POST", body: { cloudEndpointUrl: DEFAULT_PROD_API_URL } });
      assert.equal(epOnlyFromLocal.status, 409);
      assert.equal(((await epOnlyFromLocal.json()) as { code?: string }).code, "SHOP_MISMATCH");

      ws.engine.updateConfig({ doudianShopId: "FLEVER", cloudEndpointUrl: "", prodEndpointLocked: false });
      const epOnlyFromEmpty = await req("/api/workstation/config", { method: "POST", body: { cloudEndpointUrl: DEFAULT_PROD_API_URL } });
      assert.equal(epOnlyFromEmpty.status, 409);
      assert.equal(((await epOnlyFromEmpty.json()) as { code?: string }).code, "SHOP_MISMATCH");
    },
  );

  await withEngine(
    {
      doudianOrigin: TWIN_DOUDIAN,
      shopProfiles: FLEVER_PROFILES,
      initialConfig: { doudianShopId: "D1", cloudEndpointUrl: LOCAL_DB },
    },
    async ({ engine }) => {
      assert.equal(engine.getSnapshot().runtimeMode, "dev_sim");
      assert.equal(engine.getSnapshot().activeShopProfile.role, "sim");
    },
  );
});

test("ENV-02: dev-flever.mjs validates WXTZ_DOUDIAN_TEST_SHOP_ID, blocks D1/port/dir collisions, and supports --dry-run", async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
  const scriptPath = path.join(repoRoot, "scripts", "dev-flever.mjs");
  const { resolveFleverSandboxPlan } = (await import(pathToFileURL(scriptPath).href)) as DevFleverModule;

  assert.throws(() => resolveFleverSandboxPlan({ env: {}, repoRoot }), /WXTZ_DOUDIAN_TEST_SHOP_ID/);
  assert.throws(() => resolveFleverSandboxPlan({ env: { WXTZ_DOUDIAN_TEST_SHOP_ID: "not_a_number" }, repoRoot }), /合法正整数数字/);
  assert.throws(
    () => resolveFleverSandboxPlan({ env: { WXTZ_DOUDIAN_TEST_SHOP_ID: "1110001", WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1: "1110001" }, repoRoot }),
    /碰撞/,
  );
  assert.throws(
    () => resolveFleverSandboxPlan({ env: { WXTZ_DOUDIAN_TEST_SHOP_ID: "900012345", WXTZ_FLEVER_DEV_PORT: "3880" }, repoRoot }),
    /3880/,
  );
  assert.throws(
    () => resolveFleverSandboxPlan({ env: { WXTZ_DOUDIAN_TEST_SHOP_ID: "900012345", WXTZ_FLEVER_SANDBOX_DIR: path.join(os.homedir(), ".wxtz-workstation") }, repoRoot }),
    /隔离拦截/,
  );

  const plan = resolveFleverSandboxPlan({
    env: {
      WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1: "1110001",
      WXTZ_DOUDIAN_TEST_SHOP_ID: "900012345",
      WXTZ_DOUDIAN_TEST_TEMPLATE_PRODUCT_ID: "88880001",
      WXTZ_DOUDIAN_TEST_LEAF_CATEGORY_ID: "20000088",
      WXTZ_DEV_PORT: "3880",
      WXTZ_WORKSTATION_PORT: "3881",
    },
    argv: ["--dry-run"],
    repoRoot,
  });
  assert.equal(plan.dryRun, true);
  assert.equal(plan.runtimeMode, "test_shop");
  assert.equal(plan.devPort, 3890);
  assert.equal(plan.workstationPort, 3891);
  assert.equal(plan.testShopSlot, "FLEVER");
  assert.equal(plan.testShopId, "900012345");
  assert.equal(plan.templateProductId, "88880001");
  assert.equal(plan.leafCategoryId, "20000088");
  assert.equal(plan.sandboxDir, path.join(repoRoot, ".local-dev", "flever-sandbox"));
  assert.equal(plan.childEnv.WXTZ_DOUDIAN_SHOP_ID, "FLEVER");
  assert.equal(plan.childEnv.WXTZ_ENV_STAGE, "local");

  const dryOut = execFileSync(process.execPath, [scriptPath, "--dry-run", "--dev-port", "3990", "--ws-port", "3991"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1: "1110001",
      WXTZ_DOUDIAN_TEST_SHOP_ID: "900012345",
    },
    encoding: "utf8",
  });
  const parsed = JSON.parse(dryOut) as { ok: boolean; dryRun: boolean; devPort: number; workstationPort: number; runtimeMode: string; testShopId: string };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.devPort, 3990);
  assert.equal(parsed.workstationPort, 3991);
  assert.equal(parsed.runtimeMode, "test_shop");
  assert.equal(parsed.testShopId, "900012345");

  // #136: symlinked entry path must still trigger CLI execution via realpathSync main-module guard
  await withTempDir("wxtz-flever-sym-", async (dir) => {
    const linkedScript = path.join(dir, "dev-flever-link.mjs");
    fs.symlinkSync(scriptPath, linkedScript);
    const symOut = execFileSync(process.execPath, [linkedScript, "--dry-run", "--dev-port", "3992", "--ws-port", "3993"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1: "1110001",
        WXTZ_DOUDIAN_TEST_SHOP_ID: "900012345",
      },
      encoding: "utf8",
    });
    const symParsed = JSON.parse(symOut) as { ok: boolean; dryRun: boolean; devPort: number; workstationPort: number };
    assert.equal(symParsed.ok, true);
    assert.equal(symParsed.dryRun, true);
    assert.equal(symParsed.devPort, 3992);
    assert.equal(symParsed.workstationPort, 3993);
  });
});

test("READ_PAGE_SHOP_ID_EVAL extracts real Doudian fxg shop_id sources with priority and safe fallbacks", () => {
  const runEval = (env: { window?: Record<string, unknown>; cookie?: string; search?: string } = {}): string => {
    const warns: string[] = [];
    const sandbox = {
      page: { evaluate: (fn: () => unknown) => fn() },
      window: env.window ?? {},
      document: { cookie: env.cookie ?? "" },
      location: { search: env.search ?? "" },
      URLSearchParams,
      console: { warn: (...args: unknown[]) => warns.push(args.map(String).join(" ")) },
    };
    return String(vm.runInNewContext(READ_PAGE_SHOP_ID_EVAL, sandbox));
  };

  assert.equal(runEval({ window: { __shop_id: "125434203" } }), "125434203");
  assert.equal(runEval({ window: { __shop_id: 125434203 } }), "125434203");
  assert.equal(runEval({ window: { __INITIAL_USER_INFO__: { data: { id: "125434203" } } } }), "125434203");
  assert.equal(runEval({ window: { __STORE__GETTERS__: { user: { id: "125434203" } } } }), "125434203");
  assert.equal(
    runEval({ window: { __SSR_CONFIG_ECOM_FXG_ADMIN: { "fxg-admin": { userData: { user: { id: "125434203" } } } } } }),
    "125434203",
  );
  assert.equal(runEval({ window: { SlardarConfigContext: { shop_id: "125434203" } } }), "125434203");
  assert.equal(runEval({ window: { Mera: { shop_id: "125434203" } } }), "125434203");
  assert.equal(runEval({ cookie: "foo=1; ecom_gray_shop_id=125434203; bar=2" }), "125434203");

  // Explicit shop_id cookie beats ecom_gray_shop_id=0 and malformed percent-encoding still falls back cleanly
  assert.equal(runEval({ cookie: "ecom_gray_shop_id=0; shop_id=125434203" }), "125434203");
  assert.equal(
    runEval({
      cookie: "shop_id=%E0%A4%A",
      window: { __INITIAL_USER_INFO__: { data: { id: "125434203" } } },
    }),
    "125434203",
  );
  assert.equal(
    runEval({
      window: { __shop_id: "125434203", __INITIAL_USER_INFO__: { data: { id: "999999" } } },
      cookie: "ecom_gray_shop_id=888888",
    }),
    "125434203",
  );
  assert.equal(
    runEval({
      cookie: "ecom_gray_shop_id=125434203",
      window: { __INITIAL_USER_INFO__: { data: { id: "999999" } } },
    }),
    "125434203",
  );

  // Rejects invalid / placeholder values and objects
  assert.equal(
    runEval({
      window: {
        __shop_id: "0",
        __INITIAL_USER_INFO__: { data: { shop_id: "null", shopId: "undefined", id: { nested: 1 } } },
        __STORE__GETTERS__: { user: { id: -5 } },
        SlardarConfigContext: { shop_id: "NaN" },
      },
      cookie: "ecom_gray_shop_id=0; shop_id=undefined",
      search: "?shop_id=0",
    }),
    "",
  );
});

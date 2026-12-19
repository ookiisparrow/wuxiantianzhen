import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DEFAULT_STAGING_API_URL, toOutboundDoudianOrderId, type StockSyncTarget } from "@wxtz/shared";
import { assertLiveDoudianWriteAllowed, type DoudianOutboundWriteAction } from "../ego/riskForensics.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import {
  createFakeEgoBin,
  makeDispatchGroup,
  makeDraftSpec,
  makeMockCloud,
  withEngine,
  withTempDir,
  withTestBrowserLock,
} from "./_helpers.ts";

const LOCAL_DB = "http://127.0.0.1:3880/wxtz-api";
const STAGING_DB = DEFAULT_STAGING_API_URL;
const PROD_DB = "https://wxtz-prod-001.ap-shanghai.app.tcloudbase.com/wxtz-api";
const LIVE_DOUDIAN = "https://fxg.jinritemai.com";
const TWIN_DOUDIAN = "http://127.0.0.1:3905";
const ALL_ACTIONS: readonly DoudianOutboundWriteAction[] = ["dispatch_submit", "cancel_pickup", "stock_update", "product_clone"];

test("3-tier write firewall matrix: local denies all live writes, staging enforces strict allowlist, prod allows all, Digital Twin allows all", () => {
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
      () => assertLiveDoudianWriteAllowed({ cloudEndpointUrl: STAGING_DB, doudianOrigin: LIVE_DOUDIAN, action }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB/,
      `staging must reject undeclared target for ${action}`,
    );
  }

  for (const action of ["stock_update", "product_clone"] as const) {
    assert.doesNotThrow(() => assertLiveDoudianWriteAllowed({
      cloudEndpointUrl: STAGING_DB, doudianOrigin: LIVE_DOUDIAN, action,
      target: { productIds: ["3858465159429357869"], skuCodes: ["TZ-TEST-01"] },
    }));
    assert.doesNotThrow(() => assertLiveDoudianWriteAllowed({
      cloudEndpointUrl: STAGING_DB, doudianOrigin: LIVE_DOUDIAN, action,
      target: { skuCodes: ["tz-test-01"] },
    }));
    assert.throws(
      () => assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: STAGING_DB, doudianOrigin: LIVE_DOUDIAN, action,
        target: { skuCodes: ["TZ-TEST-01", "TZ-SASA-01"] },
      }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB.*TZ-SASA-01/,
    );
    assert.throws(
      () => assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: STAGING_DB, doudianOrigin: LIVE_DOUDIAN, action,
        target: { productIds: ["3858030749064233873"], skuCodes: ["TZ-TEST-01"] },
      }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB.*3858030749064233873/,
    );
    assert.throws(
      () => assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: STAGING_DB, doudianOrigin: LIVE_DOUDIAN, action,
        target: { weaverNos: ["ZJ26901"] },
      }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB/,
    );
  }

  for (const action of ["dispatch_submit", "cancel_pickup"] as const) {
    assert.doesNotThrow(() => assertLiveDoudianWriteAllowed({
      cloudEndpointUrl: STAGING_DB, doudianOrigin: LIVE_DOUDIAN, action,
      target: { weaverNos: ["ZJ26901", "ZJ26902", "熊妈妈", "猫三的小花园"] },
    }));
    assert.throws(
      () => assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: STAGING_DB, doudianOrigin: LIVE_DOUDIAN, action,
        target: { weaverNos: ["ZJ26901", "ZJ26108"] },
      }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB.*ZJ26108/,
    );
    assert.throws(
      () => assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: STAGING_DB, doudianOrigin: LIVE_DOUDIAN, action,
        target: { weaverNos: ["ZJ26901"], skuCodes: ["TZ-SASA-01"] },
      }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB.*TZ-SASA-01/,
    );
    assert.throws(
      () => assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: STAGING_DB, doudianOrigin: LIVE_DOUDIAN, action,
        target: { skuCodes: ["TZ-TEST-01"] },
      }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB/,
    );
  }

  assert.throws(
    () => assertLiveDoudianWriteAllowed({
      cloudEndpointUrl: "https://custom-pre.example.com/wxtz-api",
      envStage: "staging",
      doudianOrigin: LIVE_DOUDIAN,
      action: "dispatch_submit",
      target: { weaverNos: ["ZJ26108"] },
    }),
    /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB/,
  );
  assert.throws(
    () => assertLiveDoudianWriteAllowed({
      cloudEndpointUrl: PROD_DB,
      envStage: "prod",
      sourceCloudEndpointUrl: STAGING_DB,
      sourceEnvStage: "staging",
      doudianOrigin: LIVE_DOUDIAN,
      action: "stock_update",
      target: { skuCodes: ["TZ-SASA-01"] },
    }),
    /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB/,
    "mid-run staging -> prod flip must stay bounded by staging allowlist",
  );
});

test("WorkstationAutopilotEngine enforces 3-tier stage rules", async (t) => {
  await t.test("safe stock cruise on staging filters formal SKUs, updates only TZ-TEST-01, and resets stage on endpoint switch", async () => {
    const syncedTargets: StockSyncTarget[][] = [];
    const mixedCloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ dispatch: { douyinHorizonDays: 5 } }),
      "admin.liveSafeStockPlan": () => ({
        "TZ-TEST-01": { readyStock: 2, craftCapacity: 3, totalSafeQty: 5 },
        "TZ-SASA-01": { readyStock: 4, craftCapacity: 6, totalSafeQty: 10 },
      }),
      "admin.overview": () => ({ currentMonthSalesFen: 0, envStage: "staging" }),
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
      initialConfig: { cloudEndpointUrl: STAGING_DB, cloudAdminToken: "tok" },
      adapterOverrides: {
        async syncProductSafeStocks(targets: StockSyncTarget[]) {
          syncedTargets.push(targets);
          return { driver: "ego_cdp", updated: targets.length, skippedAligned: 0, readbackMismatches: [], details: [] };
        },
      },
    }, async ({ engine }) => {
      assert.equal(engine.getSnapshot().cloudEnvStage, "staging");
      const res = await engine.runSafeStockCruise();
      assert.equal(res.updated, 1);
      assert.deepEqual(syncedTargets.map((batch) => batch.map((item) => item.skuCode)), [["TZ-TEST-01"]]);

      engine.updateConfig({ cloudEndpointUrl: PROD_DB });
      assert.equal(engine.getSnapshot().cloudEnvStage, "prod");
      engine.updateConfig({ cloudEndpointUrl: LOCAL_DB });
      assert.equal(engine.getSnapshot().cloudEnvStage, "local");
    });
  });

  await t.test("safe stock cruise on staging with only formal SKUs throws LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB", async () => {
    let formalStockCalls = 0;
    const formalOnlyCloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ dispatch: { douyinHorizonDays: 5 } }),
      "admin.liveSafeStockPlan": () => ({ "TZ-SASA-01": { readyStock: 4, craftCapacity: 6, totalSafeQty: 10 } }),
      "admin.overview": () => ({ currentMonthSalesFen: 0, envStage: "staging" }),
      "admin.listCatalogStudioAssets": () => ({
        styles: [{ _id: "TZ-SASA-01", doudianProductId: "3858030749064233873", autoSyncDoudianStock: true }],
        products: [{ skuCode: "TZ-SASA-01", priceFen: 5800 }],
      }),
    });
    await withEngine({
      cloud: formalOnlyCloud,
      doudianOrigin: LIVE_DOUDIAN,
      initialConfig: { cloudEndpointUrl: STAGING_DB, cloudAdminToken: "tok" },
      adapterOverrides: {
        async syncProductSafeStocks() {
          formalStockCalls++;
          return { driver: "ego_cdp", updated: 1, skippedAligned: 0, readbackMismatches: [], details: [] };
        },
      },
    }, async ({ engine }) => {
      await assert.rejects(() => engine.runSafeStockCruise(), /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB/);
      assert.equal(formalStockCalls, 0);
    });
  });

  await t.test("createProductFromTemplate on staging blocks formal SKU and allows TZ-TEST-01", async () => {
    const clonedSkus: string[] = [];
    await withEngine({
      doudianOrigin: LIVE_DOUDIAN,
      initialConfig: { cloudEndpointUrl: STAGING_DB, cloudAdminToken: "tok" },
      adapterOverrides: {
        async createProductFromTemplate(spec: { skuCode: string }) {
          clonedSkus.push(spec.skuCode);
          return { ok: true, driver: "ego_cdp", mode: "SaveDraft" };
        },
      },
    }, async ({ engine }) => {
      await assert.rejects(() => engine.createProductFromTemplate(makeDraftSpec("TZ-SASA-01")), /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB/);
      const ok = await engine.createProductFromTemplate(makeDraftSpec("TZ-TEST-01"));
      assert.equal(ok.ok, true);
      assert.deepEqual(clonedSkus, ["TZ-TEST-01"]);
    });
  });

  await t.test("executeDispatchWave on staging blocks non-allowlisted weaver, allows ZJ26901, and skips empty queue", async () => {
    let queueGroups = [makeDispatchGroup({ weaverId: "usr_w_formal", weaverNo: "ZJ26108" })];
    let dispatchCalls = 0;
    await withEngine({
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups: queueGroups }),
      }),
      doudianOrigin: LIVE_DOUDIAN,
      initialConfig: { cloudEndpointUrl: STAGING_DB, cloudAdminToken: "tok", autopilotMode: "full_auto" },
      adapterOverrides: {
        async executeDispatchWave() {
          dispatchCalls++;
          return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
      },
    }, async ({ engine }) => {
      await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB.*ZJ26108/);
      assert.equal(dispatchCalls, 0);

      queueGroups = [makeDispatchGroup({ weaverId: "usr_w_test", weaverNo: "ZJ26901" })];
      const okRes = await engine.executeDispatchWave({ mode: "full_auto" });
      assert.equal(okRes.dispatchedWeavers, 1);
      assert.equal(dispatchCalls, 1);

      queueGroups = [];
      const emptyRes = await engine.executeDispatchWave({ mode: "full_auto" });
      assert.equal(emptyRes.dispatchedWeavers, 0);
      assert.equal(dispatchCalls, 1, "empty queue on staging must not issue live dispatch");
    });
  });

  await t.test("mid-run staging to prod flip during executeDispatchWave stays blocked", async () => {
    let flippedDispatchCalls = 0;
    let engFlipRef: { updateConfig: (p: { cloudEndpointUrl: string }) => unknown } | undefined;
    await withEngine({
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => {
          engFlipRef?.updateConfig({ cloudEndpointUrl: PROD_DB });
          return { groups: [makeDispatchGroup({ weaverId: "usr_w_formal", weaverNo: "ZJ26108" })] };
        },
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
      await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB/);
      assert.equal(flippedDispatchCalls, 0);
    });
  });

  await t.test("auto-cancel unpicked refunds on staging skips formal weaver and cancels only allowlisted weaver", async () => {
    const cancelledOids: string[] = [];
    const confirmedPkgIds: string[] = [];
    await withEngine({
      cloud: makeMockCloud({
        "admin.overview": () => ({
          envStage: "staging",
          aftersaleCases: [
            { packageId: "pkg_formal_1", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["6941000000000000101"], trackingNo: "YD101", weaverNo: "ZJ26108" },
            { packageId: "pkg_test_1", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["6941000000000000202"], trackingNo: "YD202", weaverNo: "ZJ26901" },
          ],
        }),
        "admin.confirmDouyinPickupCancelled": (p) => {
          confirmedPkgIds.push(String(p.packageId ?? ""));
          return { ok: true };
        },
      }),
      doudianOrigin: LIVE_DOUDIAN,
      initialConfig: { cloudEndpointUrl: STAGING_DB, cloudAdminToken: "tok", syncMode: "page_json", autoCancelUnpickedRefunds: true },
      transport: {
        async capturePassiveJson({ pageUrl }) { return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] }; },
        async executeCloneListing() { throw new Error("unused"); },
        async executeStockDrawerUpdate() { throw new Error("unused"); },
        async executeOnlinePostGroup() { throw new Error("unused"); },
        async executeAddressModalPrefill() { throw new Error("unused"); },
        async cancelOnlinePostPickup({ externalOrderId }) {
          cancelledOids.push(externalOrderId);
          return { outcome: "cancelled", detail: "ok" };
        },
      },
      adapterOverrides: {
        async pullOrdersAndAftersales() {
          return { highRiskMakingRefunds: [], captureMetrics: {}, committedSummary: { cancelPickupPendingPackageIds: ["pkg_formal_1", "pkg_test_1"] } };
        },
      },
    }, async ({ engine }) => {
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.deepEqual(cancelledOids, ["6941000000000000202"]);
      assert.deepEqual(confirmedPkgIds, ["pkg_test_1"]);
    });
  });
});

test("createEgoCliTransport blocks non-allowlisted staging writes before spawning ego-browser", async () => {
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
    const transport = createEgoCliTransport({
      egoBinPath: fakeBin,
      persistentSession: false,
      doudianOrigin: LIVE_DOUDIAN,
      getCloudEndpointUrl: () => STAGING_DB,
      getCloudEnvStage: () => "staging",
    });

    await assert.rejects(
      () => withTestBrowserLock((lockToken) => transport.executeStockDrawerUpdate({ skuCode: "TZ-SASA-01", productId: "3858030749064233873", targetStock: 5, locators: {} as never, lockToken })),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB/,
    );
    await assert.rejects(
      () => withTestBrowserLock((lockToken) => transport.executeDirectStockUpdate!({
        productId: "3858030749064233873", skuId: "sku1", skuCode: "TZ-SASA-01",
        specDetailIds: "", stepStockNum: 1, currentStock: 2, targetStock: 5, reqToken: "tok", lockToken,
      })),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB/,
    );
    await assert.rejects(
      () => withTestBrowserLock((lockToken) => transport.executeCloneListing({ cloneUrl: "https://fxg.jinritemai.com/ffa/g/create", spec: makeDraftSpec("TZ-SASA-01"), locators: {} as never, lockToken })),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB/,
    );
    await assert.rejects(
      () => withTestBrowserLock((lockToken) => transport.executeOnlinePostGroup({
        input: {
          weaverId: "usr_w1", weaverNo: "ZJ26108", doudianAddressAlias: "D1-ZJ26108", targetOrderIds: [toOutboundDoudianOrderId("6948123456789012345")],
          primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", maxFreightFen: 600, knownRefundedOrderIds: [], mode: "full_auto",
        },
        locators: {} as never,
        lockToken,
      })),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB/,
    );
    await assert.rejects(
      () => withTestBrowserLock((lockToken) => transport.cancelOnlinePostPickup!({ externalOrderId: toOutboundDoudianOrderId("6948123456789012345"), weaverNo: "ZJ26108", locators: {} as never, lockToken })),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB/,
    );
    assert.equal(fs.existsSync(spawnLog), false, "blocked staging writes must NEVER spawn ego-browser");

    const allowedCancel = await withTestBrowserLock((lockToken) => transport.cancelOnlinePostPickup!({ externalOrderId: toOutboundDoudianOrderId("6948123456789012345"), weaverNo: "ZJ26901", locators: {} as never, lockToken }));
    assert.equal(allowedCancel.outcome, "cancelled");
    assert.equal(fs.readFileSync(spawnLog, "utf8").trim(), "spawned");
  });
});

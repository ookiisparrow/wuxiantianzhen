import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { DEFAULT_DOUDIAN_GOLDEN_TEMPLATE, type DoudianShopProfile } from "@wxtz/shared";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { RiskForensicsStore } from "../ego/riskForensics.ts";
import { sanitizeShopProfiles } from "../stateStore.ts";
import { makeDeltaProbe, makeMockCloud, makeOkCap, makeTransport, withTempDir, withWorkstationServer } from "./_helpers.ts";

const LOCAL_DB = "http://127.0.0.1:3880/wxtz-api";
const LIVE_DOUDIAN = "https://fxg.jinritemai.com";

test("sanitizeShopProfiles validates entries strictly and drops invalid or empty maps", () => {
  assert.equal(sanitizeShopProfiles(null), undefined);
  assert.equal(sanitizeShopProfiles("invalid"), undefined);
  assert.equal(sanitizeShopProfiles({}), undefined);
  assert.equal(
    sanitizeShopProfiles({
      bad1: { logicalShopId: "", role: "test_shop" },
      bad2: { logicalShopId: "FLEVER", role: "unknown_role" },
      bad3: "not_an_object",
    }),
    undefined,
  );

  const parsed = sanitizeShopProfiles({
    flever: {
      logicalShopId: " flever ",
      role: "test_shop",
      platformShopId: "900012345",
      templateProductId: " 88880001 ",
      leafCategoryId: " 20000088 ",
      label: " flever 备店 ",
    },
    d1: {
      logicalShopId: "d1",
      role: "prod_shop",
      platformShopId: "0",
    },
    sim1: {
      logicalShopId: "SIM1",
      role: "sim",
      label: "本地仿真",
    },
    invalid: { logicalShopId: "BAD", role: "evil" },
  });

  assert.deepEqual(parsed, {
    FLEVER: {
      logicalShopId: "FLEVER",
      role: "test_shop",
      platformShopId: "900012345",
      templateProductId: "88880001",
      leafCategoryId: "20000088",
      label: "flever 备店",
    },
    D1: {
      logicalShopId: "D1",
      role: "prod_shop",
    },
    SIM1: {
      logicalShopId: "SIM1",
      role: "sim",
      label: "本地仿真",
    },
  });
});

test("DoudianEgoCdpDriver.setShopProfiles syncs bindings cleanly and clears observedShopId on active shop change", () => {
  const forensics = new RiskForensicsStore({ incidentsDir: null });
  const observedBindingSnapshots: Array<Record<string, string>> = [];
  const driver = new DoudianEgoCdpDriver({
    transport: makeTransport(),
    cloud: makeMockCloud({}),
    doudianShopId: "FLEVER",
  });
  driver.setForensics(forensics);
  driver.setShopBindingsObserver((b) => observedBindingSnapshots.push(b));

  driver.setShopProfiles({
    D1: { logicalShopId: "D1", role: "prod_shop", platformShopId: "1110001" },
    FLEVER: { logicalShopId: "FLEVER", role: "test_shop", platformShopId: "900012345" },
  });
  assert.deepEqual(driver.getShopBindings(), { D1: "1110001", FLEVER: "900012345" });

  forensics.recordObservedShopId("900012345");
  assert.equal(driver.getObservedShopId(), "900012345");

  driver.setShopProfiles({
    D1: { logicalShopId: "D1", role: "prod_shop", platformShopId: "1110001" },
    FLEVER: { logicalShopId: "FLEVER", role: "test_shop", platformShopId: "900099999" },
  });
  assert.equal(driver.getShopBindings().FLEVER, "900099999");
  assert.equal(driver.getObservedShopId(), undefined);

  forensics.recordObservedShopId("900099999");
  assert.equal(driver.getObservedShopId(), "900099999");

  driver.setShopProfiles({
    D1: { logicalShopId: "D1", role: "prod_shop" },
    FLEVER: { logicalShopId: "FLEVER", role: "test_shop" },
  });
  assert.equal(driver.getShopBindings().D1, undefined);
  assert.equal(driver.getShopBindings().FLEVER, undefined);
  assert.equal(driver.getObservedShopId(), undefined);
  assert.ok(observedBindingSnapshots.length >= 2);
});

test("POST /api/workstation/shop-profiles validates boundaries, persists across restart, and guards FLEVER shop switch", async () => {
  await withTempDir("wxtz-shop-profiles-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" } }),
      "admin.overview": () => ({ envStage: "local", currentMonthSalesFen: 0, aftersaleCases: [] }),
    });
    const d2Initial: Record<string, DoudianShopProfile> = {
      D2: { logicalShopId: "D2", role: "prod_shop", platformShopId: "2220002", label: "二店 D2" },
    };

    let releaseRunningGate: (() => void) | undefined;
    let enteredRunningGate: (() => void) | undefined;
    const runningGateReached = new Promise<void>((resolve) => {
      enteredRunningGate = resolve;
    });
    const runningGateHold = new Promise<void>((resolve) => {
      releaseRunningGate = resolve;
    });

    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        dispatchCheckpointPath: null,
        doudianOrigin: LIVE_DOUDIAN,
        shopProfiles: d2Initial,
        cloudClient: cloud,
        initialConfig: {
          doudianShopId: "D1",
          cloudEndpointUrl: LOCAL_DB,
          cloudAdminToken: "tok_local",
        },
        transport: makeTransport({
          async runDeltaProbe() {
            enteredRunningGate?.();
            await runningGateHold;
            return makeDeltaProbe({ ok: true, stockUpOrders: 0, observedShopId: "900012345" });
          },
          async capturePassiveJson() {
            return makeOkCap(`${LIVE_DOUDIAN}/ok?shop_id=900012345`, { code: 0, data: {} });
          },
        }),
      },
      async ({ ws, req }) => {
        const noIdSwitch = await req("/api/workstation/config", { method: "POST", body: { doudianShopId: "FLEVER" } });
        assert.equal(noIdSwitch.status, 400);
        const noIdJson = (await noIdSwitch.json()) as { code?: string; message?: string };
        assert.equal(noIdJson.code, "VALIDATION_ERROR");
        assert.match(String(noIdJson.message), /真实数字店铺 ID/);

        for (const badBody of [
          { d1PlatformShopId: "abc123" },
          { testPlatformShopId: "0900012345" },
          { testPlatformShopId: "9000 12345" },
          { testTemplateProductId: "not_num" },
          { testLeafCategoryId: "-10" },
          { testShopSlot: "D1", testPlatformShopId: "900012345" },
          { testShopSlot: "d2", testPlatformShopId: "900012345" },
        ]) {
          const r = await req("/api/workstation/shop-profiles", { method: "POST", body: badBody });
          assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
          const j = (await r.json()) as { code?: string };
          assert.equal(j.code, "VALIDATION_ERROR");
        }

        const collideD1 = await req("/api/workstation/shop-profiles", {
          method: "POST",
          body: { d1PlatformShopId: "1110001", testPlatformShopId: "1110001" },
        });
        assert.equal(collideD1.status, 400);
        assert.match(String(((await collideD1.json()) as { message?: string }).message), /不能与正式主店店铺 ID 相同/);

        const collideD2 = await req("/api/workstation/shop-profiles", {
          method: "POST",
          body: { d1PlatformShopId: "1110001", testPlatformShopId: "2220002" },
        });
        assert.equal(collideD2.status, 400);
        assert.match(String(((await collideD2.json()) as { message?: string }).message), /不能与正式主店店铺 ID 相同/);

        const saveRes = await req("/api/workstation/shop-profiles", {
          method: "POST",
          body: {
            d1PlatformShopId: "1110001",
            testShopSlot: "flever",
            testShopLabel: "FLEVER 实测店",
            testPlatformShopId: "900012345",
            testTemplateProductId: "88880001",
            testLeafCategoryId: "20000088",
          },
        });
        assert.equal(saveRes.status, 200);
        const saveJson = (await saveRes.json()) as {
          ok: boolean;
          data: {
            shopProfiles: Record<string, DoudianShopProfile>;
            runtimeMode: string;
          };
        };
        assert.equal(saveJson.ok, true);
        assert.equal(saveJson.data.shopProfiles.D1?.platformShopId, "1110001");
        assert.equal(saveJson.data.shopProfiles.D2?.platformShopId, "2220002");
        assert.equal(saveJson.data.shopProfiles.FLEVER?.platformShopId, "900012345");
        assert.equal(saveJson.data.shopProfiles.FLEVER?.templateProductId, "88880001");
        assert.equal(saveJson.data.shopProfiles.FLEVER?.leafCategoryId, "20000088");
        assert.equal(saveJson.data.shopProfiles.FLEVER?.label, "FLEVER 实测店");
        assert.equal(saveJson.data.runtimeMode, "dev_sim");

        ws.forensics.recordObservedShopId("1110001");
        assert.equal(ws.egoDriver.getObservedShopId(), "1110001");

        const switchRes = await req("/api/workstation/config", { method: "POST", body: { doudianShopId: "FLEVER" } });
        assert.equal(switchRes.status, 200);
        const switchJson = (await switchRes.json()) as {
          data: {
            runtimeMode: string;
            config: { doudianShopId: string; templateProductId: string; leafCategoryId: string };
            shopProfiles: Record<string, DoudianShopProfile>;
          };
        };
        assert.equal(switchJson.data.runtimeMode, "test_shop");
        assert.equal(switchJson.data.config.doudianShopId, "FLEVER");
        assert.equal(switchJson.data.config.templateProductId, "88880001");
        assert.equal(switchJson.data.config.leafCategoryId, "20000088");
        assert.equal(switchJson.data.shopProfiles.FLEVER?.platformShopId, "900012345");
        assert.equal(ws.egoDriver.getObservedShopId(), undefined);

        const probePromise = ws.engine.runDeltaProbe();
        await runningGateReached;
        const busyRes = await req("/api/workstation/shop-profiles", {
          method: "POST",
          body: { testPlatformShopId: "900054321" },
        });
        assert.equal(busyRes.status, 409);
        assert.equal(((await busyRes.json()) as { code?: string }).code, "WORKSTATION_BUSY");
        releaseRunningGate?.();
        await probePromise;

        const switchBackRes = await req("/api/workstation/config", { method: "POST", body: { doudianShopId: "D1" } });
        assert.equal(switchBackRes.status, 200);
        const backJson = (await switchBackRes.json()) as {
          data: {
            runtimeMode: string;
            config: { doudianShopId: string; templateProductId: string; leafCategoryId: string };
          };
        };
        assert.equal(backJson.data.runtimeMode, "dev_sim");
        assert.equal(backJson.data.config.templateProductId, DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId);
        assert.equal(backJson.data.config.leafCategoryId, DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId);
      },
    );

    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        dispatchCheckpointPath: null,
        doudianOrigin: LIVE_DOUDIAN,
        cloudClient: cloud,
      },
      async ({ req }) => {
        const stRes = await req("/api/workstation/status");
        assert.equal(stRes.status, 200);
        const stJson = (await stRes.json()) as {
          data: {
            shopProfiles: Record<string, DoudianShopProfile>;
          };
        };
        assert.equal(stJson.data.shopProfiles.D1?.platformShopId, "1110001");
        assert.equal(stJson.data.shopProfiles.D2?.platformShopId, "2220002");
        assert.equal(stJson.data.shopProfiles.FLEVER?.platformShopId, "900012345");
        assert.equal(stJson.data.shopProfiles.FLEVER?.templateProductId, "88880001");
        assert.equal(stJson.data.shopProfiles.FLEVER?.leafCategoryId, "20000088");

        const crossSlotCollisionRes = await req("/api/workstation/shop-profiles", {
          method: "POST",
          body: { testShopSlot: "SANDBOX2", d1PlatformShopId: "900012345" },
        });
        assert.equal(crossSlotCollisionRes.status, 400);
        assert.match(String(((await crossSlotCollisionRes.json()) as { message?: string }).message), /不能与正式主店/);
      },
    );
  });
});

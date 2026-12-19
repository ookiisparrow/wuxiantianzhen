import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { toOutboundDoudianOrderId } from "@wxtz/shared";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import * as browserSessionMod from "../browserSession.ts";
import { BrowserSession } from "../browserSession.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import { DEFAULT_PRIMARY_CARRIER } from "../rules/shipDefaults.ts";
import * as archGuardsMod from "./architecture-guards.test.ts";
import { createFakeEgoBin, makeDraftSpec, withTempDir } from "./_helpers.ts";

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXCLUDE_DIRS = new Set(["__tests__", "__repro__", "node_modules", "dist"]);

type VirtualSourceFile = {
  readonly rel: string;
  readonly raw: string;
};

type GuardScannerFn = (files: readonly VirtualSourceFile[]) => Promise<string[]> | string[];

function walkProdTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkProdTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

function loadRealWorkstationProdSources(): VirtualSourceFile[] {
  return walkProdTsFiles(SRC_DIR).map((abs) => ({
    rel: path.relative(SRC_DIR, abs).replace(/\\/g, "/"),
    raw: fs.readFileSync(abs, "utf8"),
  }));
}

function resolveGuardScanners(): {
  scanTransport: GuardScannerFn | null;
  scanSessionCtors: GuardScannerFn | null;
} {
  const sessionRec = browserSessionMod as Record<string, unknown>;
  const archRec = archGuardsMod as Record<string, unknown>;
  const rawTransport = sessionRec.scanEgoBrowserTransportLockViolations ?? archRec.scanEgoBrowserTransportLockViolations;
  const rawCtors = sessionRec.scanBrowserSessionCtorViolations ?? archRec.scanBrowserSessionCtorViolations;
  return {
    scanTransport: typeof rawTransport === "function" ? (rawTransport as GuardScannerFn) : null,
    scanSessionCtors: typeof rawCtors === "function" ? (rawCtors as GuardScannerFn) : null,
  };
}

test("T11a.1 (RT-10): createEgoCliTransport bound to BrowserSession rejects rogue Reflect.construct(BrowserSession, []) tokens with BROWSER_SESSION_SPLIT_OWNER", async () => {
  await withTempDir("wxtz-t11a-split-", async (dir) => {
    const fakeEgoBin = createFakeEgoBin(dir, "fake-ego", 'process.stderr.write("FAKE_EGO_INVOKED\\n"); process.exit(1);\n');
    const realSession = new BrowserSession();
    const transport = createEgoCliTransport({
      browserSession: realSession,
      doudianOrigin: "http://127.0.0.1:3905",
      egoBinPath: fakeEgoBin,
      persistentSession: false,
    });
    const locators = loadEffectiveLocators();
    const rogueSession = Reflect.construct(BrowserSession, []) as BrowserSession;

    await rogueSession.runExclusive("rogue_session_op", async (rogueToken) => {
      await assert.rejects(
        () =>
          transport.executeCloneListing({
            cloneUrl: "http://127.0.0.1:3905/ffa/g/create",
            spec: makeDraftSpec("TZ-RT10-01"),
            locators: locators.writers.productClone,
            lockToken: rogueToken,
          }),
        /BROWSER_SESSION_SPLIT_OWNER/,
        "executeCloneListing must reject lockToken minted by a rogue BrowserSession",
      );

      await assert.rejects(
        () =>
          transport.executeStockDrawerUpdate({
            skuCode: "TZ-RT10-01",
            targetStock: 5,
            locators: locators.writers.stockDrawer,
            lockToken: rogueToken,
          }),
        /BROWSER_SESSION_SPLIT_OWNER/,
        "executeStockDrawerUpdate must reject lockToken minted by a rogue BrowserSession",
      );

      await assert.rejects(
        () =>
          transport.executeDirectStockUpdate!({
            productId: "3858000001",
            skuId: "1001",
            skuCode: "TZ-RT10-01",
            specDetailIds: "1",
            stepStockNum: 0,
            currentStock: 3,
            targetStock: 5,
            reqToken: "tok_1",
            lockToken: rogueToken,
          }),
        /BROWSER_SESSION_SPLIT_OWNER/,
        "executeDirectStockUpdate must reject lockToken minted by a rogue BrowserSession",
      );

      await assert.rejects(
        () =>
          transport.executeOnlinePostGroup({
            input: {
              weaverId: "usr_w1",
              weaverNo: "ZJ26108",
              doudianAddressAlias: "D1-ZJ26108",
              targetOrderIds: [toOutboundDoudianOrderId("6948500000000000300")],
              primaryCarrier: DEFAULT_PRIMARY_CARRIER,
              fallbackCarrier: "中通快递",
              maxFreightFen: 600,
              knownRefundedOrderIds: [],
              mode: "assist_fill",
            },
            locators: locators.writers.onlinePost,
            lockToken: rogueToken,
          }),
        /BROWSER_SESSION_SPLIT_OWNER/,
        "executeOnlinePostGroup must reject lockToken minted by a rogue BrowserSession",
      );

      await assert.rejects(
        () =>
          transport.executeAddressModalPrefill({
            input: {
              alias: "D1-ZJ26108-林姨",
              contactPhone: "13800001111",
              province: "浙江省",
              city: "杭州市",
              district: "西湖区",
              detail: "测试路1号",
              smartFillLine: "D1-ZJ26108-林姨 13800001111 浙江省杭州市西湖区测试路1号",
            },
            locators: locators.writers.addressModal,
            lockToken: rogueToken,
          }),
        /BROWSER_SESSION_SPLIT_OWNER/,
        "executeAddressModalPrefill must reject lockToken minted by a rogue BrowserSession",
      );

      await assert.rejects(
        () =>
          transport.cancelOnlinePostPickup!({
            externalOrderId: toOutboundDoudianOrderId("6948500000000000300"),
            trackingNo: "YD100000001",
            locators: locators.writers.onlinePost,
            lockToken: rogueToken,
          }),
        /BROWSER_SESSION_SPLIT_OWNER/,
        "cancelOnlinePostPickup must reject lockToken minted by a rogue BrowserSession",
      );

      await assert.rejects(
        () =>
          transport.triggerExportReport!({
            reportKind: "orders",
            startSec: 1_700_000_000,
            endSec: 1_700_003_600,
            saveDir: dir,
            lockToken: rogueToken,
          }),
        /BROWSER_SESSION_SPLIT_OWNER/,
        "triggerExportReport must reject lockToken minted by a rogue BrowserSession",
      );
    });
  });
});

test("T11a.2 (RT-10): standalone createEgoCliTransport binds its first BrowserSession owner and rejects subsequent rogue BrowserSession tokens", async () => {
  await withTempDir("wxtz-t11a-standalone-", async (dir) => {
    const fakeEgoBin = createFakeEgoBin(dir, "fake-ego", 'process.stderr.write("FAKE_EGO_INVOKED\\n"); process.exit(1);\n');
    const standalone = createEgoCliTransport({
      doudianOrigin: "http://127.0.0.1:3905",
      egoBinPath: fakeEgoBin,
      persistentSession: false,
    });
    const locators = loadEffectiveLocators();
    const firstSession = new BrowserSession();
    const secondRogueSession = Reflect.construct(BrowserSession, []) as BrowserSession;

    await firstSession.runExclusive("first_owner_bind", async (firstToken) => {
      try {
        await standalone.executeStockDrawerUpdate({
          skuCode: "TZ-RT10-BIND",
          targetStock: 5,
          locators: locators.writers.stockDrawer,
          lockToken: firstToken,
        });
      } catch (err) {
        assert.doesNotMatch(
          String(err),
          /BROWSER_SESSION_SPLIT_OWNER|BROWSER_LOCK_REQUIRED/,
          `First owner lock token must be accepted by standalone transport, got: ${String(err)}`,
        );
      }
    });

    await secondRogueSession.runExclusive("second_rogue_owner", async (rogueToken) => {
      await assert.rejects(
        () =>
          standalone.executeStockDrawerUpdate({
            skuCode: "TZ-RT10-ROGUE",
            targetStock: 5,
            locators: locators.writers.stockDrawer,
            lockToken: rogueToken,
          }),
        /BROWSER_SESSION_SPLIT_OWNER/,
        "Standalone transport must reject a lockToken from a second BrowserSession after binding its first owner",
      );
    });
  });
});

test("T11a.3 (RT-10): exported workstation guard helpers reject generic methods, function-type-alias properties without BrowserLockToken, and aliased/Reflect BrowserSession construction", async () => {
  const { scanTransport, scanSessionCtors } = resolveGuardScanners();
  assert.equal(
    typeof scanTransport,
    "function",
    "Expected scanEgoBrowserTransportLockViolations(files) exported from architecture-guards.test.ts (or browserSession.ts)",
  );
  assert.equal(
    typeof scanSessionCtors,
    "function",
    "Expected scanBrowserSessionCtorViolations(files) exported from architecture-guards.test.ts (or browserSession.ts)",
  );

  const realFiles = loadRealWorkstationProdSources();
  const baseTransportViolations = await scanTransport!(realFiles);
  assert.deepEqual(baseTransportViolations, [], `Clean workstation must pass transport lock scan: ${baseTransportViolations.join("\n")}`);

  const baseCtorViolations = await scanSessionCtors!(realFiles);
  assert.deepEqual(baseCtorViolations, [], `Clean workstation must pass BrowserSession ctor scan: ${baseCtorViolations.join("\n")}`);

  const genericSmuggleViolations = await scanTransport!([
    ...realFiles,
    {
      rel: "ego/smuggledGeneric.ts",
      raw: "export interface EgoBrowserTransport { smuggledGenericWrite?<T>(params: { skuCode: string }): Promise<T>; }\n",
    },
  ]);
  assert.ok(
    genericSmuggleViolations.some((v) => v.includes("smuggledGenericWrite")),
    `Expected generic method missing BrowserLockToken to be rejected, got: [${genericSmuggleViolations.join("; ")}]`,
  );

  const aliasPropSmuggleViolations = await scanTransport!([
    ...realFiles,
    {
      rel: "ego/smuggledAliasProp.ts",
      raw: [
        "type SmuggledWriteFn = (params: { skuCode: string }) => Promise<void>;",
        "export interface EgoBrowserTransport { smuggledAliasWrite?: SmuggledWriteFn; }",
      ].join("\n"),
    },
  ]);
  assert.ok(
    aliasPropSmuggleViolations.some((v) => v.includes("smuggledAliasWrite")),
    `Expected function-type-alias property missing BrowserLockToken to be rejected, got: [${aliasPropSmuggleViolations.join("; ")}]`,
  );

  const importAliasViolations = await scanSessionCtors!([
    ...realFiles,
    {
      rel: "ego/rogueImportAlias.ts",
      raw: 'import { BrowserSession as RogueBS } from "../browserSession.ts";\nexport const rogue = new RogueBS();\n',
    },
  ]);
  assert.ok(
    importAliasViolations.some((v) => v.includes("ego/rogueImportAlias.ts")),
    `Expected aliased import BrowserSession construction to be rejected, got: [${importAliasViolations.join("; ")}]`,
  );

  const localVarAliasViolations = await scanSessionCtors!([
    ...realFiles,
    {
      rel: "writers/rogueLocalAlias.ts",
      raw: 'import { BrowserSession } from "../browserSession.ts";\nconst SessionCtor = BrowserSession;\nexport const rogue = new SessionCtor();\n',
    },
  ]);
  assert.ok(
    localVarAliasViolations.some((v) => v.includes("writers/rogueLocalAlias.ts")),
    `Expected local-variable aliased BrowserSession construction to be rejected, got: [${localVarAliasViolations.join("; ")}]`,
  );

  const reflectConstructViolations = await scanSessionCtors!([
    ...realFiles,
    {
      rel: "ego/rogueReflectConstruct.ts",
      raw: 'import { BrowserSession } from "../browserSession.ts";\nexport const rogue = Reflect.construct(BrowserSession, []);\n',
    },
  ]);
  assert.ok(
    reflectConstructViolations.some((v) => v.includes("ego/rogueReflectConstruct.ts")),
    `Expected Reflect.construct(BrowserSession, ...) outside allowed files to be rejected, got: [${reflectConstructViolations.join("; ")}]`,
  );
});

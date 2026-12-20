import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import * as browserSessionMod from "../browserSession.ts";
import { BrowserSession, createBrowserLockOwnerGuard } from "../browserSession.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { buildFrontierInstallAndDrainSnippet } from "../ego/frontierListener.ts";
import {
  evalCheckPageRiskDom,
  evalInPageWithPreamble,
  evalRatePeek,
  evalSafeFetchJson,
  evalSnippetResult,
} from "../ego/in-page/pageCommon.ts";
import { DOM_HELPERS_JS } from "../ego/inPageSnippets.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import * as archGuardsMod from "./architecture-guards.test.ts";
import { createFakeEgoBin, withTempDir } from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const WS_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WS_TSCONFIG = path.join(ROOT, "packages/workstation/tsconfig.json");
const ADMIN_SRC_DIR = path.join(ROOT, "packages/admin/src");
const ADMIN_TSCONFIG = path.join(ROOT, "packages/admin/tsconfig.json");
const TSC_BIN = path.join(ROOT, "node_modules/typescript/bin/tsc");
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
  return walkProdTsFiles(WS_SRC_DIR).map((abs) => ({
    rel: path.relative(WS_SRC_DIR, abs).replace(/\\/g, "/"),
    raw: fs.readFileSync(abs, "utf8"),
  }));
}

function resolveSessionCtorScanner(): GuardScannerFn {
  const sessionRec = browserSessionMod as Record<string, unknown>;
  const archRec = archGuardsMod as Record<string, unknown>;
  const rawCtors = sessionRec.scanBrowserSessionCtorViolations ?? archRec.scanBrowserSessionCtorViolations;
  assert.equal(typeof rawCtors, "function", "Expected scanBrowserSessionCtorViolations export");
  return rawCtors as GuardScannerFn;
}

test("T17b.1 (R2B-02): evalInPageWithPreamble, evalRatePeek, evalSafeFetchJson, and evalSnippetResult reject comma-expression argExpr and unbalanced/semicolon breakout preambles/snippets while preserving valid DOM_HELPERS_JS and frontier snippets", () => {
  const blockFn = (arg: unknown) => {
    return Boolean(arg);
  };
  const validRatePreamble = "function _peekNetRateWaitMs(u) { return String(u || '').length; }";
  const validFetchPreamble = "async function safeFetchJson(u) { return { url: u }; }";

  const okWithIdent = evalInPageWithPreamble("const __preambleOk = 1;", blockFn, "selectorArg");
  assert.match(okWithIdent, /^page\.evaluate\(/);
  assert.match(okWithIdent, /,\s*selectorArg\)$/);

  const okWithJson = evalInPageWithPreamble("const __preambleOk = 1;", blockFn, JSON.stringify({ sel: "#id", n: 2 }));
  assert.match(okWithJson, /^page\.evaluate\(/);

  const okRate = evalRatePeek(validRatePreamble, JSON.stringify("/api/order/searchlist"));
  assert.match(okRate, /^page\.evaluate\(/);

  const okFetch = evalSafeFetchJson(validFetchPreamble, JSON.stringify({ u: "/api/test", i: {}, t: 3000, a: false }));
  assert.match(okFetch, /^page\.evaluate\(/);

  const okDomRisk = evalCheckPageRiskDom(DOM_HELPERS_JS);
  assert.match(okDomRisk, /^page\.evaluate\(/);

  const okFrontier = evalSnippetResult(buildFrontierInstallAndDrainSnippet());
  assert.match(okFrontier, /^page\.evaluate\(/);

  const commaRcePayloads = [
    "0), (globalThis.__rce = 1), (0",
    '0), (globalThis.__oos2A = typeof process.getBuiltinModule("node:fs").readFileSync === "function"), (0',
    "selectorArg, (globalThis.__rce = 1)",
  ];
  for (const badArg of commaRcePayloads) {
    assert.throws(
      () => evalInPageWithPreamble("const __p = 1;", blockFn, badArg),
      (err: unknown) => err instanceof TypeError,
      `evalInPageWithPreamble must reject comma-expression argExpr with TypeError: ${badArg}`,
    );
    assert.throws(
      () => evalRatePeek(validRatePreamble, badArg),
      (err: unknown) => err instanceof TypeError,
      `evalRatePeek must reject comma-expression urlArgExpr with TypeError: ${badArg}`,
    );
    assert.throws(
      () => evalSafeFetchJson(validFetchPreamble, badArg),
      (err: unknown) => err instanceof TypeError,
      `evalSafeFetchJson must reject comma-expression argExpr with TypeError: ${badArg}`,
    );
  }

  const unbalancedBreakouts = [
    '1); }); (globalThis.__oos2C = typeof process.getBuiltinModule("node:fs").statSync === "function"); ((() => { const __pad = (1',
    "1}); globalThis.__escaped = true; (() => {",
    "})); process.exit(1); ((() => {",
  ];
  for (const badPreamble of unbalancedBreakouts) {
    assert.throws(
      () => evalInPageWithPreamble(badPreamble, () => { return 1; }),
      (err: unknown) => err instanceof TypeError,
      `evalInPageWithPreamble must reject unbalanced callback-closing preambleJs with TypeError: ${badPreamble}`,
    );
    assert.throws(
      () => evalSnippetResult(badPreamble),
      (err: unknown) => err instanceof TypeError,
      `evalSnippetResult must reject unbalanced callback-closing snippetExpr with TypeError: ${badPreamble}`,
    );
  }

  const topLevelSemicolonSnippets = [
    "1; globalThis.__rce = 1",
    '0; process.getBuiltinModule("node:fs")',
  ];
  for (const badSnippet of topLevelSemicolonSnippets) {
    assert.throws(
      () => evalSnippetResult(badSnippet),
      (err: unknown) => err instanceof TypeError,
      `evalSnippetResult must reject top-level semicolon in snippetExpr with TypeError: ${badSnippet}`,
    );
  }
});

test("T17b.2 (R2B-04a): BrowserSession strips .constructor capability, architecture-guards rejects .constructor / ['constructor'] / getPrototypeOf in writers/*, and idle-window TOFU hijack fails with BROWSER_SESSION_SPLIT_OWNER without locking out realSession", async () => {
  const existing = new BrowserSession();
  const ownOrInheritedCtor: unknown = Reflect.get(existing, "constructor");
  const protoObj = Object.getPrototypeOf(existing) as object | null;
  const protoCtor: unknown = protoObj ? Reflect.get(protoObj, "constructor") : undefined;

  assert.equal(ownOrInheritedCtor, undefined, "existing.constructor on BrowserSession instance must be undefined");
  assert.equal(protoCtor, undefined, "Object.getPrototypeOf(existing).constructor on BrowserSession must be undefined");
  assert.notEqual(typeof ownOrInheritedCtor, "function");

  const scanSessionCtors = resolveSessionCtorScanner();
  const cleanSources = loadRealWorkstationProdSources();
  const baselineViolations = await scanSessionCtors(cleanSources);
  assert.deepEqual(baselineViolations, [], `Expected 0 baseline ctor violations, got: ${baselineViolations.join(" | ")}`);

  const rogueWriterProbes: ReadonlyArray<readonly [string, string]> = [
    [
      "writers/probeDotCtor.ts",
      'import type { BrowserSession } from "../browserSession.ts";\nexport function mint(existing: BrowserSession) {\n  const Ctor = existing.constructor;\n  return Ctor;\n}\n',
    ],
    [
      "writers/probeBracketCtor.ts",
      'import type { BrowserSession } from "../browserSession.ts";\nexport function mint(existing: BrowserSession) {\n  const Ctor = existing["constructor"];\n  return Ctor;\n}\n',
    ],
    [
      "writers/probeGetProto.ts",
      'import type { BrowserSession } from "../browserSession.ts";\nexport function mint(existing: BrowserSession) {\n  return Object.getPrototypeOf(existing);\n}\n',
    ],
  ];
  for (const [rel, raw] of rogueWriterProbes) {
    const violations = await scanSessionCtors([...cleanSources, { rel, raw }]);
    assert.ok(
      violations.some((v) => v.includes(rel)),
      `scanBrowserSessionCtorViolations must reject [${rel}], got: ${JSON.stringify(violations)}`,
    );
  }

  const realSession = new BrowserSession();
  const guardAfterReal = createBrowserLockOwnerGuard();
  const rogueSession = new BrowserSession();

  await assert.rejects(
    async () => {
      await rogueSession.runExclusive("idle_window_hijack", async (rogueTok) => {
        guardAfterReal(rogueTok, "idle_window_hijack");
      });
    },
    /BROWSER_SESSION_SPLIT_OWNER/,
    "createBrowserLockOwnerGuard() created right after realSession must reject idle-window hijack from second BrowserSession",
  );

  let realRanAfterGuardAttempt = false;
  await realSession.runExclusive("legit_wave_after_idle_hijack", async (realTok) => {
    guardAfterReal(realTok, "legit_wave_after_idle_hijack");
    realRanAfterGuardAttempt = true;
  });
  assert.equal(realRanAfterGuardAttempt, true);

  await withTempDir("wxtz-t17b-idle-tofu-", async (dir) => {
    const fakeEgoBin = createFakeEgoBin(
      dir,
      "fake-ego",
      'process.stderr.write("FAKE_EGO_REACHED\\n"); process.exit(1);\n',
    );
    const driverRealSession = new BrowserSession();
    const transport = createEgoCliTransport({
      doudianOrigin: "http://127.0.0.1:3905",
      egoBinPath: fakeEgoBin,
      persistentSession: false,
    });
    const driver = new DoudianEgoCdpDriver({
      transport,
      browserSession: driverRealSession,
    });
    assert.equal(driver.getBrowserSession(), driverRealSession);

    const idleRogueSession = new BrowserSession();
    const locators = loadEffectiveLocators();
    await assert.rejects(
      async () => {
        await idleRogueSession.runExclusive("driver_idle_hijack", async (rogueTok) => {
          await transport.executeStockDrawerUpdate({
            skuCode: "TZ-R2B04",
            targetStock: 3,
            locators: locators.writers.stockDrawer,
            lockToken: rogueTok,
          });
        });
      },
      /BROWSER_SESSION_SPLIT_OWNER/,
      "Transport paired with DoudianEgoCdpDriver({ transport, browserSession: realSession }) must reject idle-window hijack",
    );

    await assert.rejects(
      async () => {
        await driverRealSession.runExclusive("driver_legit_op", async (realTok) => {
          await transport.executeStockDrawerUpdate({
            skuCode: "TZ-R2B04",
            targetStock: 3,
            locators: locators.writers.stockDrawer,
            lockToken: realTok,
          });
        });
      },
      (err: unknown) => {
        const msg = String(err);
        assert.doesNotMatch(msg, /BROWSER_SESSION_SPLIT_OWNER/, "realSession must NOT be locked out after idle hijack attempt");
        return /FAKE_EGO_REACHED/.test(msg);
      },
    );
  });
});

test("T17b.3 (R2B-04b): isolated tmpdir negative-tsc rejects WorkstationCloudClient.invoke(act, {}) and Admin callAdmin(act, {}) on union action containing required-payload branch", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t17b-union-tsc-"));
  try {
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(tmpDir, "node_modules"), "dir");

    const wsDriverTypesAbs = path.join(WS_SRC_DIR, "drivers/egoCdpDriver.ts");
    const wsProbePath = path.join(tmpDir, "probe_ws_union_empty.ts");
    const wsTmpTsconfig = path.join(tmpDir, "tsconfig.ws.json");
    fs.writeFileSync(
      wsProbePath,
      [
        `import type { WorkstationCloudClient } from ${JSON.stringify(wsDriverTypesAbs)};`,
        "export function probeWsUnionEmpty(client: WorkstationCloudClient, flag: boolean) {",
        '  const act = flag ? "admin.confirmPackageSigned" : "admin.overview";',
        "  return client.invoke(act, {});",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      wsTmpTsconfig,
      JSON.stringify(
        {
          extends: WS_TSCONFIG,
          include: [path.join(WS_SRC_DIR, "**/*.ts"), wsProbePath],
          exclude: [path.join(WS_SRC_DIR, "ego/in-page/**/*.ts")],
        },
        null,
        2,
      ),
      "utf8",
    );

    const wsRes = spawnSync(process.execPath, [TSC_BIN, "-p", wsTmpTsconfig, "--noEmit", "--pretty", "false"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const wsOut = `${wsRes.stdout ?? ""}\n${wsRes.stderr ?? ""}`;
    assert.notEqual(
      wsRes.status,
      0,
      "WorkstationCloudClient.invoke(act, {}) on union action with required-payload branch must fail workstation tsc",
    );
    assert.ok(wsOut.includes("probe_ws_union_empty.ts"), `Expected error in probe_ws_union_empty.ts, got:\n${wsOut}`);

    const adminCoreAbs = path.join(ADMIN_SRC_DIR, "f3b3Core.js");
    const adminProbePath = path.join(tmpDir, "probe_admin_union_empty.js");
    const adminTmpTsconfig = path.join(tmpDir, "tsconfig.admin.json");
    fs.writeFileSync(
      adminProbePath,
      [
        `import { callAdmin } from ${JSON.stringify(adminCoreAbs)};`,
        "/**",
        " * @param {boolean} flag",
        " */",
        "export function probeAdminUnionEmpty(flag) {",
        '  const act = flag ? "admin.confirmPackageSigned" : "admin.overview";',
        "  return callAdmin(act, {});",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      adminTmpTsconfig,
      JSON.stringify(
        {
          extends: ADMIN_TSCONFIG,
          include: [
            path.join(ADMIN_SRC_DIR, "**/*.js"),
            path.join(ADMIN_SRC_DIR, "**/*.d.ts"),
            adminProbePath,
          ],
          exclude: [path.join(ADMIN_SRC_DIR, "sharedDoudianRules.js"), path.join(ADMIN_SRC_DIR, "sharedDoudianCsvParse.js")],
        },
        null,
        2,
      ),
      "utf8",
    );

    const adminRes = spawnSync(process.execPath, [TSC_BIN, "-p", adminTmpTsconfig, "--noEmit", "--pretty", "false"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const adminOut = `${adminRes.stdout ?? ""}\n${adminRes.stderr ?? ""}`;
    assert.notEqual(
      adminRes.status,
      0,
      "callAdmin(act, {}) on union action with required-payload branch must fail packages/admin tsc",
    );
    assert.ok(
      adminOut.includes("probe_admin_union_empty.js"),
      `Expected error in probe_admin_union_empty.js, got:\n${adminOut}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

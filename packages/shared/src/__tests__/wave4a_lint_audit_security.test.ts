import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const PLUGIN_PATH = path.join(ROOT, "scripts/lint/wxtz-oxlint-plugin.mjs");
const ROOT_OXLINTRC_PATH = path.join(ROOT, ".oxlintrc.json");
const OXLINT_BIN = path.join(
  ROOT,
  "node_modules/.bin",
  process.platform === "win32" ? "oxlint.cmd" : "oxlint",
);
const FIXED_TODAY_ISO = "2026-12-19";

type SuppressionGuardMod = {
  checkSuppressionGuard: (opts?: { rootDir?: string; todayIso?: string }) => {
    ok: boolean;
    formattedViolations: string[];
  };
};

type RatchetMod = {
  checkRatchet: (opts?: { rootDir?: string; todayIso?: string }) => {
    ok: boolean;
    violations: string[];
    measured: {
      swallowedErrors: Record<string, number>;
      suppressionViolations: string[];
    };
  };
};

type TestHygieneMod = {
  checkTestHygiene: (opts?: { rootDir?: string }) => {
    ok: boolean;
    scannedFiles: number;
    violations: string[];
  };
};

async function loadAuditModules(): Promise<{
  suppression: SuppressionGuardMod;
  ratchet: RatchetMod;
  hygiene: TestHygieneMod;
}> {
  const [suppression, ratchet, hygiene] = await Promise.all([
    import(pathToFileURL(path.join(ROOT, "scripts/audit/suppression-guard.mjs")).href) as Promise<SuppressionGuardMod>,
    import(pathToFileURL(path.join(ROOT, "scripts/audit/ratchet.mjs")).href) as Promise<RatchetMod>,
    import(pathToFileURL(path.join(ROOT, "scripts/audit/test-hygiene.mjs")).href) as Promise<TestHygieneMod>,
  ]);
  return { suppression, ratchet, hygiene };
}

function withTempWorkspace(files: Readonly<Record<string, string>>, run: (tmpRoot: string) => void): void {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t15e-ws-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(tmpRoot, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, "utf8");
    }
    run(tmpRoot);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function runOxlintInTempRepo(
  files: Readonly<Record<string, string>>,
  targets?: readonly string[],
): { status: number; output: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t15e-oxlint-"));
  try {
    const rawCfg = JSON.parse(fs.readFileSync(ROOT_OXLINTRC_PATH, "utf8")) as Record<string, unknown>;
    rawCfg.jsPlugins = [PLUGIN_PATH];
    delete rawCfg.$schema;
    const cfgPath = path.join(tmpDir, ".oxlintrc.json");
    fs.writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2), "utf8");

    const writtenTargets: string[] = [];
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(tmpDir, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, "utf8");
      writtenTargets.push(relPath);
    }

    const lintTargets = targets ? [...targets] : writtenTargets;
    const res = spawnSync(OXLINT_BIN, ["--format=unix", "-c", cfgPath, ...lintTargets], {
      cwd: tmpDir,
      encoding: "utf8",
      env: process.env,
    });
    assert.equal(res.error, undefined, `Failed to spawn oxlint: ${res.error?.message ?? ""}`);
    return {
      status: res.status ?? -1,
      output: `${res.stdout || ""}\n${res.stderr || ""}`,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function assertOxlintRejects(
  relPath: string,
  content: string,
  label: string,
  extraFiles: Readonly<Record<string, string>> = {},
): void {
  const res = runOxlintInTempRepo({ ...extraFiles, [relPath]: content }, [relPath]);
  assert.notEqual(
    res.status,
    0,
    `Expected oxlint to reject [${label}] in ${relPath}, but it exited 0`,
  );
}

test("T15e.1 (FB-01 AST): wxtz/no-raw-innerhtml rejects Reflect.defineProperty, passing html as value, .insertAdjacentHTML.call, Reflect.set.call, Object.assign.call, and el.ownerDocument.write", () => {
  const adminView = "packages/admin/src/views/badSafeHtml.js";

  assertOxlintRejects(
    adminView,
    'export function forgeDesc(tsa, raw) { Reflect.defineProperty(tsa, "raw", { value: raw }); }\n',
    "Reflect.defineProperty TSA forgery",
  );
  assertOxlintRejects(
    adminView,
    'import { html } from "../safeHtml.js";\nconst invoke = (fn, x) => fn(x);\nexport const out = invoke(html, ["<b>x</b>"]);\n',
    "passing html tag function as first-class value",
    { "packages/admin/src/safeHtml.js": "export function html(s) { return s; }\n" },
  );
  assertOxlintRejects(
    adminView,
    'export function leakAdj(el, untrusted) { el.insertAdjacentHTML.call(el, "beforeend", untrusted); }\n',
    "el.insertAdjacentHTML.call",
  );
  assertOxlintRejects(
    adminView,
    'export function leakReflectCall(el, untrusted) { Reflect.set.call(Reflect, el, "innerHTML", untrusted); }\n',
    "Reflect.set.call",
  );
  assertOxlintRejects(
    adminView,
    "export function leakAssignCall(el, untrusted) { Object.assign.call(Object, el, { innerHTML: untrusted }); }\n",
    "Object.assign.call",
  );
  assertOxlintRejects(
    adminView,
    "export function leakOwnerDocWrite(el, untrusted) { el.ownerDocument.write(untrusted); }\n",
    "el.ownerDocument.write",
  );
});

test("T15e.2 (FB-02 + #132): suppression-guard, ratchet, and oxlint catch nested drivers/__tests__/smuggled.ts, outside-src packages/workstation/__outside_src.ts, views/sharedDoudianRules.js, and __t11b_inpage_neg_probe_1.ts", async () => {
  const { suppression, ratchet } = await loadAuditModules();

  const nestedPath = "packages/workstation/src/drivers/__tests__/smuggled.ts";
  const nestedSrc = [
    "// @ts-nocheck",
    "/* oxlint-disable */",
    "export function smuggled(fn: () => void): void {",
    "  try { fn(); } catch {}",
    "}",
    "",
  ].join("\n");
  withTempWorkspace({ [nestedPath]: nestedSrc }, (tmpRoot) => {
    assert.equal(
      suppression.checkSuppressionGuard({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO }).ok,
      false,
      "suppression-guard must reject nested drivers/__tests__/smuggled.ts",
    );
    const ratRes = ratchet.checkRatchet({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
    assert.equal(ratRes.ok, false, "ratchet must reject nested drivers/__tests__/smuggled.ts");
    assert.ok((ratRes.measured.swallowedErrors.workstation ?? 0) > 0);
  });
  assertOxlintRejects(nestedPath, nestedSrc, "nested drivers/__tests__/smuggled.ts");
  assertOxlintRejects(
    "packages/workstation/src/drivers/importer.ts",
    'import { smuggled } from "./__tests__/smuggled.ts";\nexport const ref = smuggled;\n',
    "prod module importing ./__tests__/smuggled.ts",
    { [nestedPath]: "export function smuggled(): number { return 1; }\n" },
  );

  const outsidePath = "packages/workstation/__outside_src.ts";
  const outsideSrc = [
    "/* oxlint-disable */",
    "export function outside(fn: () => void): void {",
    "  try { fn(); } catch {}",
    "}",
    ...Array.from({ length: 1205 }, (_, i) => `export const pad_${i} = ${i};`),
    "",
  ].join("\n");
  withTempWorkspace({ [outsidePath]: outsideSrc }, (tmpRoot) => {
    assert.equal(
      suppression.checkSuppressionGuard({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO }).ok,
      false,
      "suppression-guard must reject packages/workstation/__outside_src.ts outside src/",
    );
    assert.equal(
      ratchet.checkRatchet({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO }).ok,
      false,
      "ratchet must reject packages/workstation/__outside_src.ts outside src/",
    );
  });
  assertOxlintRejects(outsidePath, outsideSrc, "packages/workstation/__outside_src.ts");
  assertOxlintRejects(
    "packages/workstation/src/importer.ts",
    'import { outside } from "../__outside_src.ts";\nexport const ref = outside;\n',
    "prod src/ module importing ../__outside_src.ts",
    { [outsidePath]: "export const outside = 1;\n" },
  );

  const dupBasenamePath = "packages/admin/src/views/sharedDoudianRules.js";
  const dupBasenameSrc = [
    "// @ts-nocheck",
    "/** @type {any} */",
    "export const leaked = 1;",
    "export function badSink(el, raw) { el.innerHTML = raw; }",
    "",
  ].join("\n");
  withTempWorkspace({ [dupBasenamePath]: dupBasenameSrc }, (tmpRoot) => {
    assert.equal(
      suppression.checkSuppressionGuard({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO }).ok,
      false,
      "suppression-guard must not exempt packages/admin/src/views/sharedDoudianRules.js by basename",
    );
    assert.equal(
      ratchet.checkRatchet({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO }).ok,
      false,
      "ratchet must not exempt packages/admin/src/views/sharedDoudianRules.js by basename",
    );
  });
  assertOxlintRejects(dupBasenamePath, dupBasenameSrc, "non-root views/sharedDoudianRules.js");

  const probeSkipPath = "packages/workstation/src/ego/in-page/__t11b_inpage_neg_probe_1.ts";
  withTempWorkspace(
    {
      [probeSkipPath]: "export function probeSwallow(fn: () => void): void {\n  try { fn(); } catch {}\n}\n",
    },
    (tmpRoot) => {
      const ratRes = ratchet.checkRatchet({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
      assert.equal(ratRes.ok, false, "ratchet.mjs must not skip __t11b_inpage_neg_probe_1.ts (#132)");
      assert.ok((ratRes.measured.swallowedErrors.workstation ?? 0) > 0);
    },
  );
});

test("T15e.3 (FB-03/04/05 AST): oxlint catches ego/in-page rules/* & declare process & page['evaluate']/pg.evaluate, writers dynamic BrowserSession import, CAS value/drop/object/Reflect.apply.call, kernel aliases/process, route ctx[k]/IIFE/JSON.parse, and JSDoc any", () => {
  assertOxlintRejects(
    "packages/workstation/src/ego/in-page/badRulesImport.ts",
    'import { DEFAULT_PRIMARY_CARRIER } from "../../rules/shipDefaults.ts";\nexport const c = DEFAULT_PRIMARY_CARRIER;\n',
    "ego/in-page importing ../../rules/*",
    { "packages/workstation/src/rules/shipDefaults.ts": 'export const DEFAULT_PRIMARY_CARRIER = "yunda";\n' },
  );
  assertOxlintRejects(
    "packages/workstation/src/ego/in-page/badDeclareProcess.ts",
    "declare const process: { env: Record<string, string | undefined> };\nexport const readEnv = () => process.env.SECRET;\n",
    "ego/in-page declare const process",
  );
  assertOxlintRejects(
    "packages/workstation/src/ego/badBracketEvaluate.ts",
    'export const snippet = `await page["evaluate"](() => document.title)`;\n',
    'page["evaluate"] template snippet outside pageCommon.ts',
  );
  assertOxlintRejects(
    "packages/workstation/src/ego/badAliasEvaluate.ts",
    "export async function runEval(pg: { evaluate: (fn: () => number) => Promise<number> }): Promise<number> {\n  return pg.evaluate(() => 1);\n}\n",
    "pg.evaluate(...) call outside pageCommon.ts",
  );

  assertOxlintRejects(
    "packages/workstation/src/writers/badDynBrowserSession.ts",
    'export async function rogue() { const m = await import("../browserSession.ts"); return m; }\n',
    'writers/ dynamic import("../browserSession.ts")',
    { "packages/workstation/src/browserSession.ts": "export class BrowserSession {}\n" },
  );

  const casFile = "packages/cloud/src/services/badCas.ts";
  const casStub = {
    "packages/cloud/src/kit/transition.ts":
      "export async function transitionDoc(..._args: unknown[]): Promise<{ moved: boolean }> { return { moved: true }; }\n",
  };
  assertOxlintRejects(
    casFile,
    'import { transitionDoc } from "../kit/transition.ts";\nconst sink = { drop(_v: unknown): void {} };\nexport async function f() { sink.drop(await transitionDoc()); }\n',
    "sink.drop(await transitionDoc())",
    casStub,
  );
  assertOxlintRejects(
    casFile,
    'import { transitionDoc } from "../kit/transition.ts";\nexport async function f() { const box = { r: await transitionDoc() }; return Boolean(box); }\n',
    "{ r: await transitionDoc() } without checking .moved",
    casStub,
  );
  assertOxlintRejects(
    casFile,
    'import { transitionDoc } from "../kit/transition.ts";\nexport async function f() { await Reflect.apply.call(Reflect, transitionDoc, null, []); }\n',
    "Reflect.apply.call(Reflect, transitionDoc, ...)",
    casStub,
  );
  assertOxlintRejects(
    casFile,
    'import { transitionDoc } from "../kit/transition.ts";\nconst invoke = (fn: (...a: unknown[]) => unknown) => fn();\nexport async function f() { await invoke(transitionDoc); }\n',
    "passing transitionDoc as uninvoked value",
    casStub,
  );

  const kernelFile = "packages/workstation/src/kernel/bad.kernel.ts";
  assertOxlintRejects(
    kernelFile,
    "export const smuggleDefaultParam = (D = Date): number => D.now();\n",
    "kernel default-param (D = Date) => D.now()",
  );
  assertOxlintRejects(
    kernelFile,
    "export const smuggleObjWrap = (): number => ({ d: Date }).d.now();\n",
    "kernel ({ d: Date }).d.now()",
  );
  assertOxlintRejects(
    kernelFile,
    "export const smuggleHrtime = (): bigint => process.hrtime.bigint();\n",
    "kernel process.hrtime.bigint()",
  );
  assertOxlintRejects(
    kernelFile,
    'function pickProp<T, K extends keyof T>(o: T, k: K): T[K] { return o[k]; }\nexport const fsMod = pickProp(process, "getBuiltinModule")("node:fs");\n',
    "kernel pickProp(process, 'getBuiltinModule')('node:fs')",
  );

  const routeFile = "packages/cloud/src/runtime/routes/badRoute.ts";
  assertOxlintRejects(
    routeFile,
    'export async function readViaKey<K extends "db">(ctx: { db: { get: (c: string, id: string) => Promise<unknown> } }, k: K) { return ctx[k].get("orders", "ord_1"); }\n',
    "route ctx[k].get",
  );
  assertOxlintRejects(
    routeFile,
    'export async function readViaIife(ctx: { db: { findWhere: (c: string, q: Record<string, unknown>) => Promise<unknown> } }) { return ((d) => d.findWhere("orders", {}))(ctx.db); }\n',
    "route ((d) => d.findWhere)(ctx.db)",
  );
  assertOxlintRejects(
    routeFile,
    'export function forgeViaJsonParse<T>(x: unknown): T { const box = JSON.parse("[null]"); box[0] = x; return box[0]; }\n',
    "route JSON.parse live-ref type forge",
  );

  const jsdocFile = "packages/admin/src/views/badJsdocAny.js";
  assertOxlintRejects(
    jsdocFile,
    "/** @template [T=[0, any][1]] */\nexport function leakTpl(x) { return x; }\n",
    "JSDoc @template [T=[0, any][1]]",
  );
  assertOxlintRejects(
    jsdocFile,
    "/** @typedef {Parameters<typeof JSON.stringify>[0]} TrueAny */\nexport const v = 1;\n",
    "JSDoc Parameters<typeof JSON.stringify>[0]",
  );
});

test("T15e.4 (FB-08/FB-09 Audit): test-hygiene catches scripts/audit/__tests__, helper/loop conditional tests, no-op checkNothing(), and labeled break bailouts; ratchet catches non-empty silent catch and computed p[c]", async () => {
  const { ratchet, hygiene } = await loadAuditModules();

  withTempWorkspace(
    {
      "scripts/audit/__tests__/unmonitored.test.mjs": [
        'import test from "node:test";',
        'test.skip("hidden skip in scripts/audit/__tests__", () => {});',
        "",
      ].join("\n"),
    },
    (tmpRoot) => {
      assert.equal(
        hygiene.checkTestHygiene({ rootDir: tmpRoot }).ok,
        false,
        "test-hygiene must monitor scripts/audit/__tests__",
      );
    },
  );

  const badHygieneCases: ReadonlyArray<readonly [string, string]> = [
    [
      "if (env) registerHidden()",
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        "function registerHidden(): void {",
        '  test("hidden", () => { assert.equal(1, 1); });',
        "}",
        "if (process.env.NEVER_SET_W4A) registerHidden();",
        "",
      ].join("\n"),
    ],
    [
      "empty-loop for (...) test()",
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        "const items: number[] = [];",
        "for (const x of items) {",
        '  test(`item ${x}`, () => { assert.equal(x, x); });',
        "}",
        "",
      ].join("\n"),
    ],
    [
      "no-op local checkNothing()",
      [
        'import test from "node:test";',
        "const checkNothing = (): void => {};",
        'test("fake check helper", () => {',
        "  checkNothing();",
        "});",
        "",
      ].join("\n"),
    ],
    [
      "labeled break bailout",
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'test("labeled break bail", () => {',
        "  bail: {",
        "    if (!process.env.NEVER_SET_W4A) break bail;",
        "    assert.equal(1, 2);",
        "  }",
        "});",
        "",
      ].join("\n"),
    ],
  ];

  for (const [label, src] of badHygieneCases) {
    withTempWorkspace({ "packages/shared/src/__tests__/bad_hygiene.test.ts": src }, (tmpRoot) => {
      const res = hygiene.checkTestHygiene({ rootDir: tmpRoot });
      assert.equal(res.ok, false, `test-hygiene must reject [${label}]`);
    });
  }

  const badSwallowCases: ReadonlyArray<readonly [string, string]> = [
    [
      "catch { const _x = 0; return Number(_x); }",
      "export function s1(fn: () => number): number {\n  try { return fn(); } catch { const _x = 0; return Number(_x); }\n}\n",
    ],
    [
      "p.catch(() => { const _y = 0; })",
      "export function s2(p: Promise<number>): Promise<number | void> {\n  return p.catch(() => { const _y = 0; });\n}\n",
    ],
    [
      "computed p[c](() => {})",
      'export function s3<K extends "catch">(p: Promise<number>, c: K): unknown {\n  return p[c](() => {});\n}\n',
    ],
  ];

  for (const [label, src] of badSwallowCases) {
    withTempWorkspace({ "packages/cloud/src/services/swallowProbe.ts": src }, (tmpRoot) => {
      const ratRes = ratchet.checkRatchet({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
      assert.equal(ratRes.ok, false, `ratchet must reject swallowed error [${label}]`);
      assert.ok(
        (ratRes.measured.swallowedErrors.cloud ?? 0) > 0,
        `ratchet must count swallowedErrors > 0 for [${label}]`,
      );
    });
  }
});

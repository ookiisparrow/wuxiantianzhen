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
  ratchet: RatchetMod;
  hygiene: TestHygieneMod;
}> {
  const [ratchet, hygiene] = await Promise.all([
    import(pathToFileURL(path.join(ROOT, "scripts/audit/ratchet.mjs")).href) as Promise<RatchetMod>,
    import(pathToFileURL(path.join(ROOT, "scripts/audit/test-hygiene.mjs")).href) as Promise<TestHygieneMod>,
  ]);
  return { ratchet, hygiene };
}

function withTempWorkspace(files: Readonly<Record<string, string>>, run: (tmpRoot: string) => void): void {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t17c-ws-"));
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t17c-oxlint-"));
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

test("T17c.1 (R2B-01): wxtz/no-raw-innerhtml rejects namespace/dynamic safeHtml imports, Reflect.apply on defineProperty/insertAdjacentHTML/Object.assign/Reflect.set, .bind() HTML sinks, and Reflect.construct/value DOMParser", () => {
  const adminView = "packages/admin/src/views/r2b01Probe.js";
  const safeHtmlStub = { "packages/admin/src/safeHtml.js": "export function html(s) { return s; }\nexport function setHtml() {}\n" };

  assertOxlintRejects(
    adminView,
    'import * as safeMod from "../safeHtml.js";\nexport const ref = safeMod;\n',
    "import * as safeMod from safeHtml.js",
    safeHtmlStub,
  );
  assertOxlintRejects(
    adminView,
    'export async function loadSafeMod() { return import("../safeHtml.js"); }\n',
    "dynamic import('../safeHtml.js')",
    safeHtmlStub,
  );
  assertOxlintRejects(
    adminView,
    'export function forgeTsa(arr, raw) { return Reflect.apply(Reflect.defineProperty, Reflect, [arr, "raw", { value: raw }]); }\n',
    "Reflect.apply(Reflect.defineProperty, ...)",
  );
  assertOxlintRejects(
    adminView,
    'export function applyInsertAdj(el, s) { Reflect.apply(el.insertAdjacentHTML, el, ["beforeend", s]); }\n',
    "Reflect.apply(el.insertAdjacentHTML, ...)",
  );
  assertOxlintRejects(
    adminView,
    "export function applyObjAssign(el, s) { Reflect.apply(Object.assign, Object, [el, { innerHTML: s }]); }\n",
    "Reflect.apply(Object.assign, ...)",
  );
  assertOxlintRejects(
    adminView,
    'export function applyReflectSet(el, s) { Reflect.apply(Reflect.set, Reflect, [el, "innerHTML", s]); }\n',
    "Reflect.apply(Reflect.set, ...)",
  );
  assertOxlintRejects(
    adminView,
    'export function bindInsertAdj(el, s) { const fn = el.insertAdjacentHTML.bind(el); fn("beforeend", s); }\n',
    "el.insertAdjacentHTML.bind(el)(...)",
  );
  assertOxlintRejects(
    adminView,
    "export function constructParser() { return Reflect.construct(DOMParser, []); }\n",
    "Reflect.construct(DOMParser, [])",
  );
  assertOxlintRejects(
    adminView,
    "export const ParserRef = DOMParser;\n",
    "DOMParser first-class value reference",
  );
});

test("T17c.2 (R2B-03): wxtz AST rules reject globalThis/global/self/window in *.kernel.ts, object/array/helper-wrapped discarded CAS, Response/Request/.json/Object.create/Reflect.construct & pick(ctx,'db')/DB methods in routes/*.ts, and Response['json']/JSON['parse'] JSDoc any", () => {
  const kernelFile = "packages/workstation/src/kernel/r2b03Probe.kernel.ts";
  for (const [label, snippet] of [
    ["pick(globalThis, 'process')", 'function pick<T, K extends keyof T>(o: T, k: K): T[K] { return o[k]; }\nexport const p = () => pick(globalThis, "process");\n'],
    ["pick(globalThis, 'Date')", 'function pick<T, K extends keyof T>(o: T, k: K): T[K] { return o[k]; }\nexport const d = () => pick(globalThis, "Date");\n'],
    ["pick(globalThis, 'Math')", 'function pick<T, K extends keyof T>(o: T, k: K): T[K] { return o[k]; }\nexport const m = () => pick(globalThis, "Math");\n'],
    ["global identifier in *.kernel.ts", "declare const global: Record<string, unknown>;\nexport const g = () => global;\n"],
    ["self identifier in *.kernel.ts", "declare const self: Record<string, unknown>;\nexport const s = () => self;\n"],
    ["window identifier in *.kernel.ts", "declare const window: Record<string, unknown>;\nexport const w = () => window;\n"],
  ] as const) {
    assertOxlintRejects(kernelFile, snippet, label);
  }

  const casFile = "packages/cloud/src/services/r2b03CasProbe.ts";
  const casExtras = {
    "packages/cloud/src/kit/transition.ts": "export async function transitionDoc(..._args: unknown[]) { return { moved: true }; }\n",
  };
  assertOxlintRejects(
    casFile,
    [
      'import { transitionDoc } from "../kit/transition.ts";',
      "export async function run(db: unknown, pkg: unknown): Promise<void> {",
      '  const runWrapped = async () => ({ r: await transitionDoc(db, "orderPackages", pkg, "making") });',
      "  await runWrapped();",
      "}",
      "",
    ].join("\n"),
    "wrapped arrow returning { r: await transitionDoc(...) } discarded",
    casExtras,
  );
  assertOxlintRejects(
    casFile,
    [
      'import { transitionDoc } from "../kit/transition.ts";',
      "export async function wrapObj(db: unknown, pkg: unknown): Promise<{ r: unknown }> {",
      '  return { r: await transitionDoc(db, "orderPackages", pkg, "making") };',
      "}",
      "",
    ].join("\n"),
    "uninspected CAS call wrapped in returned object literal",
    casExtras,
  );
  assertOxlintRejects(
    casFile,
    [
      'import { transitionDoc } from "../kit/transition.ts";',
      "export async function wrapArr(db: unknown, pkg: unknown): Promise<unknown[]> {",
      '  return [await transitionDoc(db, "orderPackages", pkg, "making")];',
      "}",
      "",
    ].join("\n"),
    "uninspected CAS call wrapped in returned array literal",
    casExtras,
  );
  assertOxlintRejects(
    casFile,
    [
      'import { transitionDoc } from "../kit/transition.ts";',
      'const stepHelper = (db: unknown, pkg: unknown) => transitionDoc(db, "orderPackages", pkg, "making");',
      "export async function runHelper(db: unknown, pkg: unknown): Promise<void> {",
      "  await stepHelper(db, pkg);",
      "}",
      "",
    ].join("\n"),
    "discarded local CAS helper call",
    casExtras,
  );

  const routeFile = "packages/cloud/src/runtime/routes/r2b03RouteProbe.ts";
  for (const [label, snippet] of [
    [
      "new Response('[null]').json() type forge",
      'export async function forgeResp<T>(x: unknown): Promise<T> { const box = await new Response("[null]").json(); box[0] = x; return box[0]; }\n',
    ],
    [
      "new Request(...).json() type forge",
      'export async function forgeReq<T>(x: unknown): Promise<T> { const box = await new Request("https://e.local", { method: "POST", body: "[null]" }).json(); box[0] = x; return box[0]; }\n',
    ],
    [
      "arbitrary .json() call in routes/*.ts",
      "export async function callJson(r: { json: () => Promise<unknown> }) { return r.json(); }\n",
    ],
    [
      "Object.create in routes/*.ts",
      "export function makeProtoObj() { return Object.create(null); }\n",
    ],
    [
      "Reflect.construct in routes/*.ts",
      "export function makeReflectObj() { return Reflect.construct(Object, []); }\n",
    ],
    [
      "pick(ctx, 'db') in routes/*.ts",
      'function pick<T, K extends keyof T>(o: T, k: K): T[K] { return o[k]; }\nexport function stealDb(ctx: { db: unknown }) { return pick(ctx, "db"); }\n',
    ],
    [
      "direct .findWhere(...) in routes/*.ts",
      'export function qFind(store: { findWhere: (c: string, q: object) => unknown }) { return store.findWhere("orders", {}); }\n',
    ],
    [
      "direct .atomicUpdate(...) in routes/*.ts",
      'export function qAtomic(store: { atomicUpdate: (c: string, id: string, g: () => boolean, m: (x: unknown) => unknown) => unknown }) { return store.atomicUpdate("config", "k", () => true, (x) => x); }\n',
    ],
    [
      "direct .insert(...) in routes/*.ts",
      'export function qInsert(store: { insert: (c: string, d: object) => unknown }) { return store.insert("orders", {}); }\n',
    ],
    [
      "direct .put(...) in routes/*.ts",
      'export function qPut(store: { put: (c: string, d: object) => unknown }) { return store.put("config", {}); }\n',
    ],
    [
      "direct .remove(...) in routes/*.ts",
      'export function qRemove(store: { remove: (c: string, id: string) => unknown }) { return store.remove("config", "k"); }\n',
    ],
    [
      "direct .transaction(...) in routes/*.ts",
      "export function qTx(store: { transaction: (fn: () => Promise<void>) => unknown }) { return store.transaction(async () => {}); }\n",
    ],
    [
      "direct 2-arg .get(col, id) in routes/*.ts",
      'export function qGet2(store: { get: (c: string, id: string) => unknown }) { return store.get("orders", "ord_1"); }\n',
    ],
  ] as const) {
    assertOxlintRejects(routeFile, snippet, label);
  }

  const jsdocFile = "packages/admin/src/views/r2b06JsdocAny.js";
  assertOxlintRejects(
    jsdocFile,
    '/** @typedef {Awaited<ReturnType<Response["json"]>>} ResponseAny */\nexport const a = 1;\n',
    'JSDoc Awaited<ReturnType<Response["json"]>>',
  );
  assertOxlintRejects(
    jsdocFile,
    '/** @typedef {ReturnType<JSON["parse"]>} JsonIndexAny */\nexport const b = 1;\n',
    'JSDoc ReturnType<JSON["parse"]>',
  );
});

test("T17c.3 (R2B-06): ratchet.mjs counts Math.min(0,0) catches and Reflect.apply(Promise.prototype.catch, ...) as swallowedErrors, and test-hygiene.mjs rejects switch-gated test() and else-less if-only assertions", async () => {
  const { ratchet, hygiene } = await loadAuditModules();

  const swallowCases: ReadonlyArray<readonly [string, string]> = [
    [
      "catch { return Math.min(0, 0); }",
      "export function sw1(fn: () => number): number {\n  try { return fn(); } catch { return Math.min(0, 0); }\n}\n",
    ],
    [
      "p.catch(() => Math.min(0, 0))",
      "export function sw2(p: Promise<number>): Promise<number> {\n  return p.catch(() => Math.min(0, 0));\n}\n",
    ],
    [
      "Reflect.apply(Promise.prototype.catch, p, [() => {}])",
      "export function sw3(p: Promise<number>): void {\n  void Reflect.apply(Promise.prototype.catch, p, [() => {}]);\n}\n",
    ],
  ];

  for (const [label, src] of swallowCases) {
    withTempWorkspace({ "packages/cloud/src/services/r2b06SwallowProbe.ts": src }, (tmpRoot) => {
      const ratRes = ratchet.checkRatchet({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
      assert.equal(ratRes.ok, false, `ratchet must reject swallowed error [${label}]`);
      assert.ok(
        (ratRes.measured.swallowedErrors.cloud ?? 0) > 0,
        `ratchet must count swallowedErrors.cloud > 0 for [${label}]`,
      );
    });
  }

  const badHygieneCases: ReadonlyArray<readonly [string, string]> = [
    [
      "switch-gated test()",
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'switch (process.env.NEVER_SET_R2B06 ?? "off") {',
        '  case "on":',
        '    test("hidden in switch", () => { assert.equal(1, 1); });',
        "    break;",
        "}",
        "",
      ].join("\n"),
    ],
    [
      "else-less if-only assertion in test()",
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'test("unentered if zero assertion", () => {',
        '  if (process.env.NEVER_SET_R2B06 === "yes") {',
        "    assert.equal(1, 2);",
        "  }",
        "});",
        "",
      ].join("\n"),
    ],
  ];

  for (const [label, src] of badHygieneCases) {
    withTempWorkspace({ "packages/shared/src/__tests__/r2b06_bad_hygiene.test.ts": src }, (tmpRoot) => {
      const res = hygiene.checkTestHygiene({ rootDir: tmpRoot });
      assert.equal(res.ok, false, `test-hygiene must reject [${label}]`);
    });
  }
});

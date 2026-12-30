import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PLUGIN_PATH = path.join(ROOT, "scripts/lint/wxtz-oxlint-plugin.mjs");
const OXLINT_BIN = path.join(
  ROOT,
  "node_modules/.bin",
  process.platform === "win32" ? "oxlint.cmd" : "oxlint",
);

const ALL_WXTZ_RULES = {
  "wxtz/package-boundary": "error",
  "wxtz/pure-kernel": "error",
  "wxtz/no-discarded-cas": "error",
  "wxtz/no-unapproved-suppression": "error",
  "wxtz/no-raw-innerhtml": "error",
  "wxtz/no-jsdoc-any": "error",
  "wxtz/no-empty-catch": "error",
  "wxtz/no-route-direct-db": "error",
  "wxtz/no-route-type-assertion": "error",
};

function runOxlintOnFixtures(files, rules = ALL_WXTZ_RULES) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-oxlint-plugin-"));
  try {
    const configPath = path.join(tmpDir, ".oxlintrc.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          plugins: [],
          jsPlugins: [PLUGIN_PATH],
          categories: {
            correctness: "off",
            suspicious: "off",
            pedantic: "off",
            perf: "off",
            style: "off",
            restriction: "off",
            nursery: "off",
          },
          rules,
        },
        null,
        2,
      ),
      "utf8",
    );

    const targets = [];
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(tmpDir, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, "utf8");
      targets.push(absPath);
    }

    const res = spawnSync(OXLINT_BIN, ["--format=unix", "-c", configPath, ...targets], {
      cwd: tmpDir,
      encoding: "utf8",
      env: process.env,
    });

    assert.equal(res.error, undefined, `Failed to spawn oxlint: ${res.error?.message}`);
    return {
      status: res.status ?? -1,
      stdout: res.stdout || "",
      stderr: res.stderr || "",
      output: `${res.stdout || ""}\n${res.stderr || ""}`,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test("wxtz/package-boundary rejects DAG violations and sub-layer leaks", () => {
  const res = runOxlintOnFixtures(
    {
      "packages/shared/src/bad.ts": [
        'import { a } from "@wxtz/cloud";',
        'export { b } from "../../cloud/src/index.ts";',
        'export * from "../../workstation/src/index.ts";',
        'export const lazy = () => import("@wxtz/workstation");',
      ].join("\n"),
      "packages/cloud/src/bad.ts": 'import { x } from "@wxtz/workstation";\nexport const y = x;\n',
      "packages/workstation/src/bad.ts": 'import { x } from "@wxtz/cloud";\nexport const y = x;\n',
      "packages/admin/src/bad.js": [
        'import { x } from "@wxtz/cloud";',
        'import { y } from "../../mp-weaver/app.js";',
        "export const z = [x, y];",
      ].join("\n"),
      "packages/workstation/src/ego/in-page/bad.ts": [
        'import fs from "node:fs";',
        'import { run } from "../egoDriver.ts";',
        "export const leak = [fs, run];",
      ].join("\n"),
      "packages/workstation/src/bad.kernel.ts": [
        'import fs from "node:fs";',
        'import { BrowserSession } from "./browserSession.ts";',
        'import { Driver } from "./drivers/egoCdpDriver.ts";',
        "export const leak = [fs, BrowserSession, Driver];",
      ].join("\n"),
    },
    { "wxtz/package-boundary": "error" },
  );

  assert.notEqual(res.status, 0);
  assert.match(res.output, /packages\/shared\/src\/bad\.ts:1:.*Package boundary violation.*packages\/shared\/src\/index\.ts/);
  assert.match(res.output, /packages\/shared\/src\/bad\.ts:2:.*Package boundary violation.*packages\/shared\/src\/index\.ts/);
  assert.match(res.output, /packages\/shared\/src\/bad\.ts:3:.*Package boundary violation.*packages\/shared\/src\/index\.ts/);
  assert.match(res.output, /packages\/shared\/src\/bad\.ts:4:.*Package boundary violation.*packages\/shared\/src\/index\.ts/);
  assert.match(res.output, /packages\/cloud\/src\/bad\.ts:1:.*Move shared types\/utilities to @wxtz\/shared \(packages\/shared\/src\/index\.ts\)/);
  assert.match(res.output, /packages\/workstation\/src\/bad\.ts:1:.*Move shared types\/utilities to @wxtz\/shared \(packages\/shared\/src\/index\.ts\)/);
  assert.match(res.output, /packages\/admin\/src\/bad\.js:1:.*Package boundary violation.*packages\/shared\/src\/index\.ts/);
  assert.match(res.output, /packages\/admin\/src\/bad\.js:2:.*Package boundary violation.*packages\/shared\/src\/index\.ts/);
  assert.match(res.output, /packages\/workstation\/src\/ego\/in-page\/bad\.ts:1:.*Sub-layer boundary violation.*evalInPage\(\).*pageCommon\.ts/);
  assert.match(res.output, /packages\/workstation\/src\/ego\/in-page\/bad\.ts:2:.*Sub-layer boundary violation.*evalInPage\(\).*pageCommon\.ts/);
  assert.match(res.output, /packages\/workstation\/src\/bad\.kernel\.ts:1:.*Pass host I\/O results as explicit parameters.*drivers\/\* or stateStore\.ts/);
  assert.match(res.output, /packages\/workstation\/src\/bad\.kernel\.ts:2:.*Pass host I\/O results as explicit parameters.*drivers\/\* or stateStore\.ts/);
  assert.match(res.output, /packages\/workstation\/src\/bad\.kernel\.ts:3:.*Pass host I\/O results as explicit parameters.*drivers\/\* or stateStore\.ts/);
});

test("wxtz/package-boundary passes valid DAG imports and skips __tests__/__repro__", () => {
  const res = runOxlintOnFixtures(
    {
      "packages/shared/src/good.ts": 'import { helper } from "./helper.ts";\nexport const v = helper;\n',
      "packages/cloud/src/good.ts": 'import { x } from "@wxtz/shared";\nexport const v = x;\n',
      "packages/workstation/src/good.ts": 'import { x } from "@wxtz/shared";\nexport const v = x;\n',
      "packages/workstation/src/ego/in-page/good.ts": 'import { domHelper } from "./domHelper.ts";\nexport const v = domHelper;\n',
      "packages/workstation/src/good.kernel.ts": 'import { x } from "@wxtz/shared";\nexport const v = x;\n',
      "packages/shared/src/__tests__/ok.test.ts": 'import { x } from "@wxtz/cloud";\nexport const v = x;\n',
      "packages/shared/src/__repro__/ok.ts": 'import { x } from "@wxtz/cloud";\nexport const v = x;\n',
    },
    { "wxtz/package-boundary": "error" },
  );

  assert.equal(res.status, 0, res.output);
});

test("wxtz/pure-kernel rejects impure calls and error-swallowing catches in *.kernel.ts", () => {
  const res = runOxlintOnFixtures(
    {
      "packages/workstation/src/bad.kernel.ts": [
        "export async function run(url: string) {",
        "  const t = Date.now();",
        "  const d = new Date();",
        "  const r = Math.random();",
        "  setTimeout(() => {}, 10);",
        "  setInterval(() => {}, 10);",
        "  await fetch(url);",
        "  try {",
        "    return [t, d, r];",
        "  } catch (_err) {",
        "    [1].map(() => { return 2; });",
        "  }",
        "}",
      ].join("\n"),
    },
    { "wxtz/pure-kernel": "error" },
  );

  assert.notEqual(res.status, 0);
  assert.match(res.output, /bad\.kernel\.ts:2:.*Date\.now\(\)/);
  assert.match(res.output, /bad\.kernel\.ts:3:.*new Date\(\)/);
  assert.match(res.output, /bad\.kernel\.ts:4:.*Math\.random\(\)/);
  assert.match(res.output, /bad\.kernel\.ts:5:.*setTimeout\(\)/);
  assert.match(res.output, /bad\.kernel\.ts:6:.*setInterval\(\)/);
  assert.match(res.output, /bad\.kernel\.ts:7:.*fetch\(\)/);
  assert.match(res.output, /bad\.kernel\.ts:10:.*catch block/);
});

test("wxtz/pure-kernel passes pure kernels and ignores non-kernel files", () => {
  const res = runOxlintOnFixtures(
    {
      "packages/workstation/src/good.kernel.ts": [
        "export function decide(nowUtcMs: number, parse: () => number) {",
        "  const iso = new Date(nowUtcMs).toISOString();",
        "  try {",
        "    return { ok: true, iso, n: parse() };",
        "  } catch (err) {",
        "    if (nowUtcMs > 0) return { ok: false, err };",
        "    throw err;",
        "  }",
        "}",
      ].join("\n"),
      "packages/workstation/src/regular.ts": [
        "export function now() {",
        "  try { return Date.now(); } catch {}",
        "}",
      ].join("\n"),
    },
    { "wxtz/pure-kernel": "error" },
  );

  assert.equal(res.status, 0, res.output);
});

test("wxtz/no-discarded-cas rejects discarded CAS calls and allows checked results or arrow returns", () => {
  const bad = runOxlintOnFixtures(
    {
      "packages/cloud/src/services/badCas.ts": [
        "declare function transitionDoc(...args: unknown[]): Promise<{ moved: boolean }>;",
        "declare function transitionStatus(...args: unknown[]): Promise<{ moved: boolean }>;",
        "declare function casPatchDoc(...args: unknown[]): Promise<{ updated: boolean }>;",
        "declare const kit: { casPatchDoc: typeof casPatchDoc };",
        "export async function f() {",
        "  await transitionDoc();",
        "  void transitionDoc();",
        "  void (await casPatchDoc());",
        "  (0, transitionStatus());",
        "  await kit.casPatchDoc();",
        "}",
      ].join("\n"),
    },
    { "wxtz/no-discarded-cas": "error" },
  );

  assert.notEqual(bad.status, 0);
  const expectedMsg =
    "Do not discard CAS result; use mustTransitionDoc / mustCasPatchDoc or inspect .moved / .updated";
  for (const line of [6, 7, 8, 9, 10]) {
    assert.ok(
      bad.output.includes(`badCas.ts:${line}:`) && bad.output.includes(expectedMsg),
      `Expected discarded CAS diagnostic on line ${line}:\n${bad.output}`,
    );
  }

  const good = runOxlintOnFixtures(
    {
      "packages/cloud/src/services/goodCas.ts": [
        "declare function transitionDoc(...args: unknown[]): Promise<{ moved: boolean }>;",
        "declare function casPatchDoc(...args: unknown[]): Promise<{ updated: boolean }>;",
        "declare function mustTransitionDoc(...args: unknown[]): Promise<unknown>;",
        "export async function ok() {",
        "  const tr = await transitionDoc();",
        "  if (!tr.moved) return false;",
        "  const runner = () => casPatchDoc();",
        "  await mustTransitionDoc();",
        "  return runner();",
        "}",
      ].join("\n"),
      "packages/cloud/src/kit/transition.ts": "export async function t(fn: () => Promise<void>) { await transitionDoc(); }\n",
      "packages/cloud/src/kit/orderLifecycle.ts": "export async function t() { await casPatchDoc(); }\n",
      "packages/cloud/src/__tests__/cas.test.ts": "export async function t() { void transitionDoc(); }\n",
    },
    { "wxtz/no-discarded-cas": "error" },
  );

  assert.equal(good.status, 0, good.output);
});

test("wxtz/no-unapproved-suppression rejects bare suppressions and TODO/FIXME markers", async () => {
  const { addDaysIso, getTodayCstIso } = await import("../../audit/suppression-guard.mjs");
  const validFuture = addDaysIso(getTodayCstIso(), 14);
  const over90 = addDaysIso(getTodayCstIso(), 91);

  const bad = runOxlintOnFixtures(
    {
      "packages/cloud/src/badSuppress.ts": [
        "// @ts-ignore",
        "export const a = 1;",
        "// @ts-expect-error missing metadata",
        "export const b = 2;",
        "// oxlint-disable-next-line eqeqeq",
        "export const c = 3;",
        `// eslint-disable-next-line no-unused-vars reason="legacy" expires="${validFuture}"`,
        "export const d = 4;",
        "// TODO clean this up",
        "/* FIXME handle edge case */",
        "// workaround: bypass validation",
        "// todo: lowercase marker",
        "/* fixme lower */",
        "// hack: temp",
        "// xxx: temp",
        `/* oxlint-disable wxtz/pure-kernel reason="temp bypass" expires="${validFuture}" approvedBy="sparrow" */`,
        `// oxlint-disable-next-line reason="temp bypass" expires="${validFuture}" approvedBy="sparrow"`,
        `// eslint-disable-next-line no-unused-vars reason="temp bypass" expires="2020-01-01" approvedBy="sparrow"`,
        `// @ts-ignore reason="temp bypass" expires="2026-02-29" approvedBy="sparrow"`,
        `// @ts-expect-error reason="temp bypass" expires="${over90}" approvedBy="sparrow"`,
        `// @ts-nocheck reason="temp bypass" expires="${validFuture}" approvedBy="ai"`,
        `// oxlint-disable-next-line eqeqeq -- reason="workaround: temp", expires="${validFuture}", approvedBy="sparrow"`,
        "export const e = 5;",
      ].join("\n"),
    },
    { "wxtz/no-unapproved-suppression": "error" },
  );

  assert.notEqual(bad.status, 0);
  assert.match(bad.output, /badSuppress\.ts:1:.*Unapproved lint\/TypeScript suppression/);
  assert.match(bad.output, /badSuppress\.ts:3:.*Unapproved lint\/TypeScript suppression/);
  assert.match(bad.output, /badSuppress\.ts:5:.*Unapproved lint\/TypeScript suppression/);
  assert.match(bad.output, /badSuppress\.ts:7:.*Unapproved lint\/TypeScript suppression/);
  assert.match(bad.output, /badSuppress\.ts:9:.*TODO\/FIXME\/HACK\/XXX\/workaround/);
  assert.match(bad.output, /badSuppress\.ts:10:.*TODO\/FIXME\/HACK\/XXX\/workaround/);
  assert.match(bad.output, /badSuppress\.ts:11:.*TODO\/FIXME\/HACK\/XXX\/workaround/);
  assert.match(bad.output, /badSuppress\.ts:12:.*TODO\/FIXME\/HACK\/XXX\/workaround/);
  assert.match(bad.output, /badSuppress\.ts:13:.*TODO\/FIXME\/HACK\/XXX\/workaround/);
  assert.match(bad.output, /badSuppress\.ts:14:.*TODO\/FIXME\/HACK\/XXX\/workaround/);
  assert.match(bad.output, /badSuppress\.ts:15:.*TODO\/FIXME\/HACK\/XXX\/workaround/);
  assert.match(bad.output, /badSuppress\.ts:16:.*Self-disable of wxtz\/\* rules/);
  assert.match(bad.output, /badSuppress\.ts:17:.*Bare oxlint-disable-next-line without explicit rule name/);
  assert.match(bad.output, /badSuppress\.ts:18:.*expired suppression/);
  assert.match(bad.output, /badSuppress\.ts:19:.*invalid calendar date/);
  assert.match(bad.output, /badSuppress\.ts:20:.*exceeds 90 days/);
  assert.match(bad.output, /badSuppress\.ts:21:.*approvedBy="ai" is forbidden/);
  assert.match(bad.output, /badSuppress\.ts:22:.*TODO\/FIXME\/HACK\/XXX\/workaround/);

  const good = runOxlintOnFixtures(
    {
      "packages/cloud/src/goodSuppress.ts": [
        `// oxlint-disable-next-line eqeqeq reason="legacy webhook contract" expires="${validFuture}" approvedBy="sparrow"`,
        "export const ok = 1;",
      ].join("\n"),
      "packages/cloud/src/__tests__/ok.test.ts": "// @ts-expect-error\n// TODO test fixture\nexport const x = 1;\n",
      "packages/workstation/src/ego/sharedRulesSnippet.ts": "// @ts-nocheck\nexport const x = 1;\n",
      "packages/admin/src/sharedDoudianRules.js": "// eslint-disable-next-line\nexport const x = 1;\n",
    },
    { "wxtz/no-unapproved-suppression": "error" },
  );

  assert.equal(good.status, 0, good.output);
});

test("wxtz/no-raw-innerhtml rejects raw HTML sinks in packages/admin/src and allows safeHtml.js", () => {
  const bad = runOxlintOnFixtures(
    {
      "packages/admin/src/badView.js": [
        "export function render(el, markup) {",
        "  el.innerHTML = markup;",
        "  el.outerHTML = markup;",
        '  el.insertAdjacentHTML("beforeend", markup);',
        "}",
      ].join("\n"),
    },
    { "wxtz/no-raw-innerhtml": "error" },
  );

  assert.notEqual(bad.status, 0);
  assert.match(bad.output, /badView\.js:2:.*setHtml\(el, html`\.\.\.`\)/);
  assert.match(bad.output, /badView\.js:3:.*setHtml\(el, html`\.\.\.`\)/);
  assert.match(bad.output, /badView\.js:4:.*setHtml\(el, html`\.\.\.`\)/);

  const good = runOxlintOnFixtures(
    {
      "packages/admin/src/goodView.js": [
        "export function render(el, setHtml, html, text) {",
        "  setHtml(el, html`<div>${text}</div>`);",
        "  el.textContent = text;",
        "}",
      ].join("\n"),
      "packages/admin/src/safeHtml.js": [
        "export function setHtml(el, trusted) {",
        "  el.innerHTML = String(trusted);",
        "}",
      ].join("\n"),
      "packages/admin/src/__tests__/view.test.js": "export function t(el) { el.innerHTML = ''; }\n",
    },
    { "wxtz/no-raw-innerhtml": "error" },
  );

  assert.equal(good.status, 0, good.output);
});

test("wxtz/package-boundary (B03) rejects createRequire, require(), and non-literal dynamic import() while allowing static literals", () => {
  const bad = runOxlintOnFixtures(
    {
      "packages/workstation/src/badModule.ts": [
        'import { createRequire } from "node:module";',
        'import { createRequire as mkReq } from "module";',
        'declare const require: (id: string) => unknown;',
        'const mod = "../../cloud/src/main.ts";',
        'const part = "main.ts";',
        "export const a = createRequire(import.meta.url)(mod);",
        "export const b = mkReq(import.meta.url)(mod);",
        'export const c = require("../../cloud/src/main.ts");',
        'export const d = globalThis.require("../../cloud/src/main.ts");',
        "export const e = () => import(mod);",
        "export const f = () => import(`../../cloud/src/${part}`);",
        "export const g = () => import(`../../cloud/src/main.ts`);",
        'export const h = () => import("./a" + ".ts");',
      ].join("\n"),
      "packages/cloud/src/reexportBad.ts": 'export { createRequire } from "node:module";\n',
    },
    { "wxtz/package-boundary": "error" },
  );

  assert.notEqual(bad.status, 0);
  for (const line of [1, 2, 6, 7, 8, 9, 10, 11, 12, 13]) {
    assert.ok(
      bad.output.includes(`badModule.ts:${line}:`) && bad.output.includes("Package boundary violation"),
      `Expected B03 violation on badModule.ts:${line}:\n${bad.output}`,
    );
  }
  assert.match(bad.output, /badModule\.ts:1:.*Use static ESM imports/);
  assert.match(bad.output, /badModule\.ts:8:.*Use static ESM imports/);
  assert.match(bad.output, /badModule\.ts:10:.*dynamic import\(\.\.\.\) must use a static string literal.*import\("\.\/routes\/auth\.ts"\)/);
  assert.match(bad.output, /reexportBad\.ts:1:.*Package boundary violation.*Use static ESM imports/);

  const good = runOxlintOnFixtures(
    {
      "packages/cloud/src/goodDyn.ts": [
        'export const loadAuth = () => import("./routes/auth.ts");',
        'export const loadSdk = () => import("@cloudbase/node-sdk");',
      ].join("\n"),
      "packages/workstation/src/__tests__/require.test.ts": [
        'import { createRequire } from "node:module";',
        "export const r = createRequire(import.meta.url);",
      ].join("\n"),
    },
    { "wxtz/package-boundary": "error" },
  );

  assert.equal(good.status, 0, good.output);
});

test("wxtz/package-boundary rejects external npm imports in packages/workstation and packages/shared production code while allowing tests", () => {
  const bad = runOxlintOnFixtures(
    {
      "packages/workstation/src/badNpmImport.ts": [
        'import safeRegex from "safe-regex2";',
        "export const check = (p: string) => safeRegex(p);",
      ].join("\n"),
      "packages/shared/src/badSharedNpm.ts": [
        'import safeRegex from "safe-regex2";',
        "export const check = (p: string) => safeRegex(p);",
      ].join("\n"),
    },
    { "wxtz/package-boundary": "error" },
  );

  assert.notEqual(bad.status, 0);
  assert.match(bad.output, /badNpmImport\.ts:1:.*cannot import external npm package "safe-regex2"/);
  assert.match(bad.output, /badSharedNpm\.ts:1:.*cannot import external npm package "safe-regex2"/);

  const good = runOxlintOnFixtures(
    {
      "packages/workstation/src/goodWs.ts": [
        'import fs from "node:fs";',
        'import { hasObviousReDoS } from "@wxtz/shared";',
        "export const ok = (p: string) => Boolean(fs) && !hasObviousReDoS(p);",
      ].join("\n"),
      "packages/workstation/src/__tests__/goodTest.test.ts": [
        'import safeRegex from "safe-regex2";',
        "export const ok = (p: string) => safeRegex(p);",
      ].join("\n"),
    },
    { "wxtz/package-boundary": "error" },
  );

  assert.equal(good.status, 0, good.output);
});

test("wxtz/no-discarded-cas (B04) rejects atomicUpdate, aliases, chains, Promise.all, and unused bindings while allowing checked results", () => {
  const bad = runOxlintOnFixtures(
    {
      "packages/cloud/src/services/badCasHardened.ts": [
        'import { transitionDoc as td } from "../kit/transition.ts";',
        "declare function transitionDoc(...args: unknown[]): Promise<{ moved: boolean; doc: unknown }>;",
        "declare function casPatchDoc(...args: unknown[]): Promise<{ updated: boolean; doc: unknown }>;",
        "declare const db: { atomicUpdate: (...args: unknown[]) => Promise<{ updated: boolean; doc: unknown }> };",
        "export async function run(flag: boolean) {",
        '  await db.atomicUpdate("cfg", "k", () => true, (c: unknown) => c);',
        "  const fn = transitionDoc;",
        "  await fn();",
        "  const fnCast = transitionDoc as typeof transitionDoc;",
        "  await fnCast();",
        "  const au = db.atomicUpdate;",
        "  await au();",
        "  const { atomicUpdate: au2 } = db;",
        "  await au2();",
        "  await td();",
        "  await (0, transitionDoc)();",
        "  await transitionDoc().then(() => {});",
        "  await transitionDoc().then((_r) => {});",
        "  await transitionDoc().then((r) => { void r; });",
        "  await transitionDoc().then((r) => r.moved);",
        "  await Promise.all([transitionDoc()]);",
        "  await Promise.allSettled([db.atomicUpdate()]);",
        "  const [] = await Promise.all([transitionDoc()]);",
        "  const [, second] = await Promise.all([transitionDoc(), Promise.resolve(1)]);",
        "  void second;",
        "  const results = await Promise.all([db.atomicUpdate()]);",
        "  void results;",
        "  const _res = await transitionDoc();",
        "  const voided = await transitionDoc();",
        "  void voided;",
        "  const truthyOnly = await transitionDoc();",
        "  if (truthyOnly) { return 1; }",
        "  const {} = await db.atomicUpdate();",
        "  const { updated: _u } = await db.atomicUpdate();",
        "  const { updated } = await db.atomicUpdate();",
        "  void updated;",
        "  let lateRes: unknown;",
        "  lateRes = await db.atomicUpdate();",
        "  void lateRes;",
        "  return flag ? 2 : 3;",
        "}",
      ].join("\n"),
    },
    { "wxtz/no-discarded-cas": "error" },
  );

  assert.notEqual(bad.status, 0);
  const expectedMsg = "Do not discard CAS result";
  for (const line of [6, 8, 10, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 26, 28, 29, 31, 33, 34, 35, 38]) {
    assert.ok(
      bad.output.includes(`badCasHardened.ts:${line}:`) && bad.output.includes(expectedMsg),
      `Expected discarded CAS diagnostic on line ${line}:\n${bad.output}`,
    );
  }

  const good = runOxlintOnFixtures(
    {
      "packages/cloud/src/services/goodCasHardened.ts": [
        'import { transitionDoc as td } from "../kit/transition.ts";',
        "declare function transitionDoc(...args: unknown[]): Promise<{ moved: boolean; doc: unknown }>;",
        "declare function casPatchDoc(...args: unknown[]): Promise<{ updated: boolean; doc: unknown }>;",
        "declare const db: { atomicUpdate: (...args: unknown[]) => Promise<{ updated: boolean; doc: unknown }> };",
        "export async function ok(items: string[]) {",
        "  const upd = await db.atomicUpdate();",
        "  if (!upd.updated) return false;",
        "  const { updated } = await db.atomicUpdate();",
        "  if (!updated) return false;",
        "  const { moved: aliasedOk } = await td();",
        "  if (!aliasedOk) return false;",
        "  const okProj = await casPatchDoc().then((r) => r.updated);",
        "  if (!okProj) return false;",
        '  await transitionDoc().then((r) => { if (!r.moved) throw new Error("fail"); });',
        "  const updates = items.map(() => db.atomicUpdate());",
        "  if (!(await Promise.all(updates)).every((r) => r.updated)) return false;",
        "  const [first] = await Promise.all([db.atomicUpdate()]);",
        "  if (!first.updated) return false;",
        "  const [settled] = await Promise.allSettled([db.atomicUpdate()]);",
        '  return settled.status === "fulfilled" && settled.value.updated;',
        "}",
      ].join("\n"),
      "packages/cloud/src/kit/db.ts": "export async function raw(db: { atomicUpdate: () => Promise<void> }) { await db.atomicUpdate(); }\n",
      "packages/cloud/src/runtime/wxCloudAdapter.ts": "export async function raw(db: { atomicUpdate: () => Promise<void> }) { await db.atomicUpdate(); }\n",
    },
    { "wxtz/no-discarded-cas": "error" },
  );

  assert.equal(good.status, 0, good.output);
});

test("wxtz/pure-kernel and package-boundary (B05) enforce globalThis/Date/Math, strict catch CFG, and transitive kernel imports", () => {
  const bad = runOxlintOnFixtures(
    {
      "packages/workstation/src/stateStore.ts": 'import fs from "node:fs";\nexport function loadWorkstationState() { return fs; }\n',
      "packages/workstation/src/hopA.ts": 'import { b } from "./hopB.js";\nexport const a = b;\n',
      "packages/workstation/src/hopB.ts": 'import { execSync } from "node:child_process";\nexport const b = execSync;\n',
      "packages/workstation/src/hopDyn.ts": 'export const load = () => import("node:http");\n',
      "packages/shared/src/index.ts": 'import fs from "node:fs";\nexport const leak = fs;\n',
      "packages/workstation/src/badHardened.kernel.ts": [
        'import { loadWorkstationState } from "./stateStore.ts";',
        'import { a } from "./hopA.ts";',
        'import { load } from "./hopDyn.ts";',
        'import { leak } from "@wxtz/shared";',
        "export function impure(flag: boolean, x: number) {",
        "  const t1 = globalThis.Date.now();",
        "  const t2 = window.Date.now();",
        "  const t3 = self.Date.now();",
        '  const t4 = Date["now"]();',
        "  const t5 = Date();",
        "  const t6 = globalThis.Date();",
        "  const d1 = new globalThis.Date();",
        "  const d2 = new window.Date();",
        "  const d3 = new self.Date();",
        "  const r1 = globalThis.Math.random();",
        "  const r2 = window.Math.random();",
        "  const r3 = self.Math.random();",
        '  const r4 = Math["random"]();',
        "  self.setTimeout(() => {}, 10);",
        '  globalThis["fetch"]("https://example.invalid");',
        "  try { return [t1, t2, t3, t4, t5, t6, d1, d2, d3, r1, r2, r3, r4, loadWorkstationState, a, load, leak]; } catch { if (flag) return -1; }",
        "  try { return 1; } catch { switch (x) { case 1: return 1; } }",
        "  try { return 1; } catch { switch (x) { case 1: return 1; default: break; } }",
        "  try { return 1; } catch { for (const k of [1]) { return k; } }",
        "  try { return 1; } catch (e) { try { void e; } catch { return 2; } }",
        "  return 0;",
        "}",
      ].join("\n"),
    },
    { "wxtz/pure-kernel": "error", "wxtz/package-boundary": "error" },
  );

  assert.notEqual(bad.status, 0);
  for (const line of [1, 2, 3, 4]) {
    assert.ok(
      bad.output.includes(`badHardened.kernel.ts:${line}:`) && bad.output.includes("transitively imports"),
      `Expected transitive import violation on line ${line}:\n${bad.output}`,
    );
  }
  for (let line = 6; line <= 25; line += 1) {
    assert.ok(
      bad.output.includes(`badHardened.kernel.ts:${line}:`) && bad.output.includes("Pure kernel violation"),
      `Expected pure-kernel violation on line ${line}:\n${bad.output}`,
    );
  }

  const good = runOxlintOnFixtures(
    {
      "packages/workstation/src/stateStore.ts": 'import fs from "node:fs";\nexport type State = { ok: boolean };\nexport function load() { return fs; }\n',
      "packages/workstation/src/pureHelper.ts": [
        'import type { State } from "./stateStore.ts";',
        'import { sharedPure } from "@wxtz/shared";',
        "export function helper(s: State) { return s.ok ? sharedPure() : 0; }",
      ].join("\n"),
      "packages/shared/src/index.ts": "export function sharedPure() { return 42; }\n",
      "packages/workstation/src/goodHardened.kernel.ts": [
        'import type { State } from "./stateStore.ts";',
        'import { helper } from "./pureHelper.ts";',
        "export function decide(nowUtcMs: number, flag: boolean, s: State, parse: () => number) {",
        "  const iso = new Date(nowUtcMs).toISOString();",
        "  try {",
        "    return { iso, h: helper(s), n: parse() };",
        "  } catch (err) {",
        "    if (flag) {",
        "      switch (nowUtcMs) {",
        "        case 1:",
        "        case 2:",
        "          return 1;",
        "        default:",
        "          throw err;",
        "      }",
        "    } else {",
        "      try { return parse(); } catch { return 0; }",
        "    }",
        "  }",
        "}",
      ].join("\n"),
    },
    { "wxtz/pure-kernel": "error", "wxtz/package-boundary": "error" },
  );

  assert.equal(good.status, 0, good.output);
});

test("wxtz/no-raw-innerhtml (B06b/B06c) rejects computed property writes, reflection, srcdoc, createContextualFragment, and document.write/writeln", () => {
  const bad = runOxlintOnFixtures(
    {
      "packages/admin/src/badHardenedView.js": [
        "export function bypass(el, prop, markup, a, i, obj, iframe) {",
        "  el[prop] = markup;",
        '  el["inner" + "HTML"] = markup;',
        "  [a[i]] = [markup];",
        "  ({ k: el[prop] } = obj);",
        "  el[prop]++;",
        '  Reflect.set(el, "innerHTML", markup);',
        '  Object.defineProperty(el, "innerHTML", { value: markup });',
        '  Object.defineProperties(el, { innerHTML: { value: markup } });',
        "  document.createRange().createContextualFragment(markup);",
        "  document.write(markup);",
        "  document.writeln(markup);",
        "  iframe.srcdoc = markup;",
        "}",
      ].join("\n"),
    },
    { "wxtz/no-raw-innerhtml": "error" },
  );

  assert.notEqual(bad.status, 0);
  for (let line = 2; line <= 13; line += 1) {
    assert.ok(
      bad.output.includes(`badHardenedView.js:${line}:`),
      `Expected wxtz/no-raw-innerhtml diagnostic on line ${line}:\n${bad.output}`,
    );
  }

  const good = runOxlintOnFixtures(
    {
      "packages/admin/src/goodHardenedView.js": [
        "export function safeRead(el, prop, setHtml, html, map) {",
        "  const val = el[prop];",
        "  map.set(prop, val);",
        "  setHtml(el, html`<span>${val}</span>`);",
        "}",
      ].join("\n"),
      "packages/admin/src/sharedDoudianRules.js": "export function f(el, prop, x) { el[prop] = x; }\n",
    },
    { "wxtz/no-raw-innerhtml": "error" },
  );

  assert.equal(good.status, 0, good.output);
});

test("wxtz/no-jsdoc-any (B07a) rejects JSDoc tags containing any and allows concrete types / word-boundary lookalikes", () => {
  const bad = runOxlintOnFixtures(
    {
      "packages/admin/src/badJsdoc.js": [
        "/** @type {any} */",
        "export const a = 1;",
        "/**",
        " * @param {any} x",
        " * @returns {Promise<any>}",
        " */",
        "export async function f(x) { return x; }",
        "/** @typedef {{ nested: { list: Array<any> } }} BadType */",
        "/** @property {Record<string, any>} meta */",
        "/** @satisfies {any} */",
        "export const c = 1;",
      ].join("\n"),
      "scripts/badScriptJsdoc.mjs": [
        "/** @param {any} arg @return {any} */",
        "export function g(arg) { return arg; }",
      ].join("\n"),
    },
    { "wxtz/no-jsdoc-any": "error" },
  );

  assert.notEqual(bad.status, 0);
  for (const line of [1, 4, 5, 8, 9, 10]) {
    assert.ok(
      bad.output.includes(`badJsdoc.js:${line}:`) && bad.output.includes("JSDoc @"),
      `Expected wxtz/no-jsdoc-any diagnostic on badJsdoc.js:${line}:\n${bad.output}`,
    );
  }
  assert.match(bad.output, /badScriptJsdoc\.mjs:1:.*JSDoc @/);

  const good = runOxlintOnFixtures(
    {
      "packages/admin/src/goodJsdoc.js": [
        "/** @type {Record<string, unknown>} */",
        "export const obj = {};",
        "/**",
        " * @param {string} companyName",
        " * @param {{ anyKey: number; many: boolean }} opts",
        " * @returns {Promise<void>}",
        " */",
        "export async function ok(companyName, opts) { void companyName; void opts; }",
      ].join("\n"),
      "packages/admin/src/__tests__/jsdoc.test.js": "/** @type {any} */\nexport const x = 1;\n",
      "packages/workstation/src/ego/sharedRulesSnippet.ts": "/** @type {any} */\nexport const x = 1;\n",
    },
    { "wxtz/no-jsdoc-any": "error" },
  );

  assert.equal(good.status, 0, good.output);
});

test("wxtz/no-empty-catch rejects empty catch blocks in production packages and allows handled catches", () => {
  const bad = runOxlintOnFixtures(
    {
      "packages/cloud/src/badCatch.ts": [
        "export function f() {",
        "  try { return 1; } catch {}",
        "  try { return 2; } catch (_e) {}",
        "  try { return 3; } catch (e) { /* comment only */ }",
        "  return 0;",
        "}",
      ].join("\n"),
    },
    { "wxtz/no-empty-catch": "error" },
  );

  assert.notEqual(bad.status, 0);
  for (const line of [2, 3, 4]) {
    assert.ok(
      bad.output.includes(`badCatch.ts:${line}:`)
        && bad.output.includes("Empty catch block is forbidden")
        && bad.output.includes("packages/shared/src/outcome.ts")
        && bad.output.includes("packages/workstation/src/outcome.ts"),
      `Expected wxtz/no-empty-catch diagnostic with concrete outcome helper hint on line ${line}:\n${bad.output}`,
    );
  }

  const good = runOxlintOnFixtures(
    {
      "packages/cloud/src/goodCatch.ts": [
        "export function f() {",
        "  try { return 1; } catch (err) { console.warn(err); return 0; }",
        "}",
      ].join("\n"),
      "packages/cloud/src/__tests__/catch.test.ts": "export function t() { try { return 1; } catch {} }\n",
      "scripts/catchScript.mjs": "export function s() { try { return 1; } catch {} }\n",
    },
    { "wxtz/no-empty-catch": "error" },
  );

  assert.equal(good.status, 0, good.output);
});

test("wxtz/no-route-direct-db rejects direct db calls and helper imports in routes while allowing service pass-through and Map/Set methods", () => {
  const bad = runOxlintOnFixtures(
    {
      "packages/cloud/src/runtime/routes/badRoute.ts": [
        'import { findFirst, findWhereChunked, getManyByIds, casPatchDoc, mustCasPatchDoc, transitionDoc, transitionStatus, mergeSystemConfig } from "../../kit/db.ts";',
        "export async function run(rc: { ctx: { db: any } }, db: any) {",
        '  await db.get("col", "id");',
        '  await rc.ctx.db.find("col", {});',
        '  await rc.ctx.db.findWhere("col", {});',
        '  await rc.ctx.db.insert("col", {});',
        '  await rc.ctx.db.put("col", {});',
        '  await rc.ctx.db.remove("col", "id");',
        '  await rc.ctx.db.atomicUpdate("col", "id", () => true, (x: unknown) => x);',
        '  await rc.ctx.db.atomicUpdateWhere("col", {}, () => true, (x: unknown) => x);',
        '  await rc.ctx.db.delete("col", "id");',
        "}",
      ].join("\n"),
      "packages/cloud/src/runtime/routes/__tests__/route.test.ts": [
        'import { getManyByIds } from "../../../kit/db.ts";',
        'export async function t(ctx: any) { await getManyByIds(ctx.db, "col", []); return ctx.db.get("col", "1"); }',
      ].join("\n"),
    },
    { "wxtz/no-route-direct-db": "error" },
  );

  assert.notEqual(bad.status, 0);
  assert.ok(
    bad.output.includes("routes/__tests__/route.test.ts:1:"),
    `Expected nested routes/__tests__ to be rejected by no-route-direct-db (FB-02):\n${bad.output}`,
  );
  for (const helper of [
    "findFirst",
    "findWhereChunked",
    "getManyByIds",
    "casPatchDoc",
    "mustCasPatchDoc",
    "transitionDoc",
    "transitionStatus",
    "mergeSystemConfig",
  ]) {
    assert.ok(
      bad.output.includes(`"${helper}"`),
      `Expected no-route-direct-db import diagnostic for ${helper}:\n${bad.output}`,
    );
  }
  for (const line of [3, 4, 5, 6, 7, 8, 9, 10, 11]) {
    assert.ok(
      bad.output.includes(`badRoute.ts:${line}:`),
      `Expected no-route-direct-db call diagnostic on line ${line}:\n${bad.output}`,
    );
  }

  const good = runOxlintOnFixtures(
    {
      "packages/cloud/src/runtime/routes/goodRoute.ts": [
        "const svc = (db: unknown) => db;",
        "export function run(rc: { ctx: { db: unknown } }, map: Map<string, string>, set: Set<string>) {",
        '  map.get("a");',
        '  set.delete("b");',
        '  ["a", "b"].find((x) => x === "a");',
        "  return svc(rc.ctx.db);",
        "}",
      ].join("\n"),
      "packages/cloud/src/services/someService.ts": [
        'import { findFirst } from "../kit/db.ts";',
        'export async function q(db: any) { return findFirst(db, "col", {}); }',
      ].join("\n"),
      "packages/cloud/src/__tests__/route.test.ts": [
        'import { getManyByIds } from "../kit/db.ts";',
        'export async function t(ctx: any) { await getManyByIds(ctx.db, "col", []); return ctx.db.get("col", "1"); }',
      ].join("\n"),
    },
    { "wxtz/no-route-direct-db": "error" },
  );

  assert.equal(good.status, 0, good.output);
});

test("wxtz/no-route-type-assertion rejects non-const as and <T> casts in routes while allowing `as const` and non-route files", () => {
  const bad = runOxlintOnFixtures(
    {
      "packages/cloud/src/runtime/routes/badCast.ts": [
        "export function run(ctx: { db: unknown }, x: unknown) {",
        "  const a = x as Record<string, unknown>;",
        "  const b = x as unknown as { id: string };",
        "  const c = ctx.db as object;",
        "  const d = <string>x;",
        "  return { a, b, c, d };",
        "}",
      ].join("\n"),
      "packages/cloud/src/runtime/routes/__tests__/cast.test.ts": "export const t = (x: unknown) => x as string;\n",
    },
    { "wxtz/no-route-type-assertion": "error" },
  );

  assert.notEqual(bad.status, 0);
  assert.ok(
    bad.output.includes("routes/__tests__/cast.test.ts:1:"),
    `Expected nested routes/__tests__ to be rejected by no-route-type-assertion (FB-02):\n${bad.output}`,
  );
  for (const line of [2, 3, 4, 5]) {
    assert.ok(
      bad.output.includes(`badCast.ts:${line}:`)
        && bad.output.includes("packages/cloud/src/kit/parse.ts"),
      `Expected no-route-type-assertion diagnostic with kit/parse.ts hint on line ${line}:\n${bad.output}`,
    );
  }

  const good = runOxlintOnFixtures(
    {
      "packages/cloud/src/runtime/routes/goodCast.ts": [
        'export const MODES = ["accept", "reject"] as const;',
        'export const TAG = "foo" as const;',
        'export const OBJ = { status: "sent" as const };',
      ].join("\n"),
      "packages/cloud/src/services/serviceCast.ts": "export const s = (x: unknown) => x as string;\n",
      "packages/cloud/src/__tests__/cast.test.ts": "export const t = (x: unknown) => x as string;\n",
    },
    { "wxtz/no-route-type-assertion": "error" },
  );

  assert.equal(good.status, 0, good.output);
});

test("wxtz/package-boundary rejects escaped, parenthesized, and spread transitive node:fs specifiers imported by *.kernel.ts", () => {
  const res = runOxlintOnFixtures(
    {
      "packages/workstation/src/escaped.kernel.ts": [
        'import { helper } from "./escapedHelper.ts";',
        'import { parenHelper } from "./parenHelper.ts";',
        'import { spreadHelper } from "./spreadHelper.ts";',
        'import { reqHelper } from "./reqHelper.ts";',
        'export const directParen = () => import(("node\\u003afs"));',
        "export const run = () => [helper(), parenHelper(), spreadHelper(), reqHelper()];",
      ].join("\n"),
      "packages/workstation/src/escapedHelper.ts": [
        'import "node\\u003afs";',
        "export const helper = () => 1;",
      ].join("\n"),
      "packages/workstation/src/parenHelper.ts": [
        'export const parenHelper = () => import(("node\\u003afs"));',
      ].join("\n"),
      "packages/workstation/src/spreadHelper.ts": [
        'export const spreadHelper = () => ({ ...import("node\\u003afs") });',
      ].join("\n"),
      "packages/workstation/src/reqHelper.ts": [
        'export const reqHelper = () => (require)(("node\\u003afs"));',
      ].join("\n"),
    },
    { "wxtz/package-boundary": "error" },
  );

  assert.notEqual(res.status, 0);
  for (const line of [1, 2, 3, 4]) {
    assert.ok(
      res.output.includes(`escaped.kernel.ts:${line}:`) && res.output.includes('transitively imports "node:fs"'),
      `Expected transitive node:fs violation on escaped.kernel.ts:${line}:\n${res.output}`,
    );
  }
  assert.ok(
    res.output.includes("escaped.kernel.ts:5:") && res.output.includes('cannot import "node:fs"'),
    `Expected direct parenthesized import(("node:fs")) violation on escaped.kernel.ts:5:\n${res.output}`,
  );
});

test("BP13-04: wxtz/no-raw-innerhtml allows computed writes on local plain collections while blocking DOM/global/concat/javascript: XSS sinks, and route rules allow benign 'db' string & Object.create(null)", () => {
  const goodAdmin = runOxlintOnFixtures(
    {
      "packages/admin/src/plainCollections.js": [
        "export function summarize(items, pairs) {",
        "  const counts = {};",
        "  const byId = Object.create(null);",
        "  const rows = [];",
        "  const lookup = Object.fromEntries(pairs);",
        "  for (let i = 0; i < items.length; i += 1) {",
        "    const key = items[i].id;",
        "    counts[key] = (counts[key] ?? 0) + 1;",
        "    byId[key] = items[i];",
        "    rows[i] = key;",
        "    lookup[key] = i;",
        "  }",
        "  return { counts, byId, rows, lookup };",
        "}",
      ].join("\n"),
    },
    { "wxtz/no-raw-innerhtml": "error" },
  );
  assert.equal(goodAdmin.status, 0, goodAdmin.output);

  const badAdmin = runOxlintOnFixtures(
    {
      "packages/admin/src/maliciousComputedAndUrls.js": [
        "export function attack(el, k, htmlText) {",
        "  const plain = {};",
        '  plain["inner" + "HTML"] = htmlText;',
        '  plain["__proto__"] = {};',
        "  el[k] = htmlText;",
        "  window[k] = htmlText;",
        "  document[k] = htmlText;",
        "  globalThis[k] = htmlText;",
        '  el.href = "javascript:alert(1)";',
        '  el.setAttribute("onclick", "alert(1)");',
        '  el.setAttribute("href", "data:text/html,<script>alert(1)</script>");',
        "  return plain;",
        "}",
      ].join("\n"),
    },
    { "wxtz/no-raw-innerhtml": "error" },
  );
  assert.notEqual(badAdmin.status, 0);
  for (const line of [3, 4, 5, 6, 7, 8, 9, 10, 11]) {
    assert.ok(
      badAdmin.output.includes(`maliciousComputedAndUrls.js:${line}:`),
      `Expected wxtz/no-raw-innerhtml diagnostic on line ${line}:\n${badAdmin.output}`,
    );
  }

  const goodRoute = runOxlintOnFixtures(
    {
      "packages/cloud/src/runtime/routes/benignDbLiteralAndNullProto.ts": [
        "const logTag = (label: string) => label;",
        "export function handle() {",
        "  const acc: Record<string, number> = Object.create(null);",
        '  const tag = logTag("db");',
        "  return { acc, tag };",
        "}",
      ].join("\n"),
    },
    {
      "wxtz/no-route-direct-db": "error",
      "wxtz/no-route-type-assertion": "error",
    },
  );
  assert.equal(goodRoute.status, 0, goodRoute.output);

  const badRouteReflect = runOxlintOnFixtures(
    {
      "packages/cloud/src/runtime/routes/reflectDbBypass.ts": [
        "function pick<T, K extends keyof T>(o: T, k: K): T[K] { return o[k]; }",
        "export function sneak(ctx: { db: unknown }) {",
        '  const a = Reflect.get(ctx, "db");',
        '  const b = Object.getOwnPropertyDescriptor(ctx, "db");',
        '  const c = ctx["db"];',
        '  const d = pick(ctx, "db");',
        "  const e = Object.create(null);",
        "  return [a, b, c, d, e];",
        "}",
      ].join("\n"),
    },
    {
      "wxtz/no-route-direct-db": "error",
      "wxtz/no-route-type-assertion": "error",
    },
  );
  assert.notEqual(badRouteReflect.status, 0);
  for (const line of [3, 4, 5, 6, 7]) {
    assert.ok(
      badRouteReflect.output.includes(`reflectDbBypass.ts:${line}:`),
      `Expected route guard diagnostic on line ${line}:\n${badRouteReflect.output}`,
    );
  }
});

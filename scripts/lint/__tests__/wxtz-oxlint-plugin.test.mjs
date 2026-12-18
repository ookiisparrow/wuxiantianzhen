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
  assert.match(res.output, /packages\/shared\/src\/bad\.ts:1:.*Package boundary violation/);
  assert.match(res.output, /packages\/shared\/src\/bad\.ts:2:.*Package boundary violation/);
  assert.match(res.output, /packages\/shared\/src\/bad\.ts:3:.*Package boundary violation/);
  assert.match(res.output, /packages\/shared\/src\/bad\.ts:4:.*Package boundary violation/);
  assert.match(res.output, /packages\/cloud\/src\/bad\.ts:1:.*Move shared types\/utilities to @wxtz\/shared/);
  assert.match(res.output, /packages\/workstation\/src\/bad\.ts:1:.*Move shared types\/utilities to @wxtz\/shared/);
  assert.match(res.output, /packages\/admin\/src\/bad\.js:1:.*Package boundary violation/);
  assert.match(res.output, /packages\/admin\/src\/bad\.js:2:.*Package boundary violation/);
  assert.match(res.output, /packages\/workstation\/src\/ego\/in-page\/bad\.ts:1:.*Sub-layer boundary violation/);
  assert.match(res.output, /packages\/workstation\/src\/ego\/in-page\/bad\.ts:2:.*Sub-layer boundary violation/);
  assert.match(res.output, /packages\/workstation\/src\/bad\.kernel\.ts:1:.*Pass host I\/O results as explicit parameters/);
  assert.match(res.output, /packages\/workstation\/src\/bad\.kernel\.ts:2:.*Pass host I\/O results as explicit parameters/);
  assert.match(res.output, /packages\/workstation\/src\/bad\.kernel\.ts:3:.*Pass host I\/O results as explicit parameters/);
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

test("wxtz/no-unapproved-suppression rejects bare suppressions and TODO/FIXME markers", () => {
  const bad = runOxlintOnFixtures(
    {
      "packages/cloud/src/badSuppress.ts": [
        "// @ts-ignore",
        "export const a = 1;",
        "// @ts-expect-error missing metadata",
        "export const b = 2;",
        "// oxlint-disable-next-line eqeqeq",
        "export const c = 3;",
        '// eslint-disable-next-line no-unused-vars reason="legacy" expires="2026-12-31"',
        "export const d = 4;",
        "// TODO clean this up",
        "/* FIXME handle edge case */",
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
  assert.match(bad.output, /badSuppress\.ts:9:.*TODO\/FIXME\/HACK\/XXX/);
  assert.match(bad.output, /badSuppress\.ts:10:.*TODO\/FIXME\/HACK\/XXX/);

  const good = runOxlintOnFixtures(
    {
      "packages/cloud/src/goodSuppress.ts": [
        '// oxlint-disable-next-line eqeqeq reason="legacy webhook contract" expires="2026-12-31" approvedBy="sparrow"',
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

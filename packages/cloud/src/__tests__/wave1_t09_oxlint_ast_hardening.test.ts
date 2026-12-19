import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const PLUGIN_PATH = path.join(ROOT, "scripts/lint/wxtz-oxlint-plugin.mjs");
const OXLINT_BIN = path.join(
  ROOT,
  "node_modules/.bin",
  process.platform === "win32" ? "oxlint.cmd" : "oxlint",
);

const ALL_WXTZ_RULES: Readonly<Record<string, "error">> = {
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

function runOxlintSingleFixture(
  relPath: string,
  content: string,
  rules: Readonly<Record<string, "error">> = ALL_WXTZ_RULES,
): { status: number; output: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t09-oxlint-"));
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

    const absPath = path.join(tmpDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf8");

    const res = spawnSync(OXLINT_BIN, ["--format=unix", "-c", configPath, absPath], {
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

function assertOxlintRejects(relPath: string, content: string, label: string): void {
  const res = runOxlintSingleFixture(relPath, content);
  assert.notEqual(
    res.status,
    0,
    `Expected oxlint to reject [${label}] in ${relPath}, but it exited 0`,
  );
}

test("T09-1 (RT-05 AST): wxtz/no-raw-innerhtml rejects html(tsa) CallExpression, Object.assign(el, patchVar), aliased Reflect/document, getOwnPropertyDescriptors, setHTMLUnsafe, and parseHTMLUnsafe", () => {
  const adminFile = "packages/admin/src/views/bad.js";

  assertOxlintRejects(
    adminFile,
    'import { html } from "../safeHtml.js";\nconst tsa = Object.assign(["<b>x</b>"], { raw: ["<b>x</b>"] });\nexport const out = html(tsa);\n',
    "html(tsa) normal CallExpression",
  );
  assertOxlintRejects(
    adminFile,
    "export function applyPatch(el, patchVar) { Object.assign(el, patchVar); }\n",
    "Object.assign(el, patchVar)",
  );
  assertOxlintRejects(
    adminFile,
    'export function setViaAlias(el, x) { const R = Reflect; R.set(el, "innerHTML", x); }\n',
    "aliased Reflect.set(el, 'innerHTML', x)",
  );
  assertOxlintRejects(
    adminFile,
    "export function writeViaAlias(x) { const doc = document; doc.write(x); }\n",
    "aliased document.write(x)",
  );
  assertOxlintRejects(
    adminFile,
    "export const descs = Object.getOwnPropertyDescriptors(Element.prototype);\n",
    "Object.getOwnPropertyDescriptors",
  );
  assertOxlintRejects(
    adminFile,
    "export function unsafeEl(el, x) { el.setHTMLUnsafe(x); }\n",
    "el.setHTMLUnsafe(x)",
  );
  assertOxlintRejects(
    adminFile,
    "export function unsafeDoc(x) { return Document.parseHTMLUnsafe(x); }\n",
    "Document.parseHTMLUnsafe(x)",
  );

  const okRes = runOxlintSingleFixture(
    adminFile,
    'import { html, setHtml } from "../safeHtml.js";\nexport function ok(el, name) { setHtml(el, html`<div>${name}</div>`); }\n',
  );
  assert.equal(okRes.status, 0, `Expected tagged html\`...\` + setHtml to pass, got: ${okRes.output}`);
});

test("T09-2 (RT-11): wxtz/no-discarded-cas rejects transitionDoc.call, Reflect.apply(transitionDoc), sink.x = await transitionDoc(), and ignore(await transitionDoc())", () => {
  const svcFile = "packages/cloud/src/services/badCas.ts";

  assertOxlintRejects(
    svcFile,
    'export async function f(transitionDoc: (...a: unknown[]) => Promise<{ moved: boolean }>) { await transitionDoc.call(null, "a"); }\n',
    "transitionDoc.call(...)",
  );
  assertOxlintRejects(
    svcFile,
    "export async function f(transitionDoc: (...a: unknown[]) => Promise<{ moved: boolean }>) { await Reflect.apply(transitionDoc, null, []); }\n",
    "Reflect.apply(transitionDoc, ...)",
  );
  assertOxlintRejects(
    svcFile,
    "export async function f(transitionDoc: () => Promise<{ moved: boolean }>, sink: { x?: unknown }) { sink.x = await transitionDoc(); }\n",
    "sink.x = await transitionDoc(...)",
  );
  assertOxlintRejects(
    svcFile,
    "function ignore(_v: unknown): void {}\nexport async function f(transitionDoc: () => Promise<{ moved: boolean }>) { ignore(await transitionDoc()); }\n",
    "ignore(await transitionDoc(...))",
  );
});

test("T09-3 (RT-12): wxtz/pure-kernel & package-boundary reject aliased Date/Math/crypto/performance/fetch, new Date(...[]), queueMicrotask, and computed process[key]('node:fs')", () => {
  const kernelFile = "packages/workstation/src/kernel/bad.kernel.ts";

  assertOxlintRejects(
    kernelFile,
    "const D = Date;\nexport const now = (): number => D.now();\n",
    "aliased Date in *.kernel.ts",
  );
  assertOxlintRejects(
    kernelFile,
    "const M = Math;\nexport const rnd = (): number => M.random();\n",
    "aliased Math in *.kernel.ts",
  );
  assertOxlintRejects(
    kernelFile,
    "const c = crypto;\nexport const id = (): string => c.randomUUID();\n",
    "aliased crypto in *.kernel.ts",
  );
  assertOxlintRejects(
    kernelFile,
    "const p = performance;\nexport const t = (): number => p.now();\n",
    "aliased performance in *.kernel.ts",
  );
  assertOxlintRejects(
    kernelFile,
    'const fn = fetch;\nexport const load = () => fn("https://example.com");\n',
    "aliased fetch in *.kernel.ts",
  );
  assertOxlintRejects(
    kernelFile,
    "export const makeNow = (): Date => new Date(...([] as []));\n",
    "new Date(...[]) spread in *.kernel.ts",
  );
  assertOxlintRejects(
    kernelFile,
    "export const defer = (cb: () => void): void => { queueMicrotask(cb); };\n",
    "queueMicrotask in *.kernel.ts",
  );
  assertOxlintRejects(
    kernelFile,
    'const key = "getBuiltinModule" as const;\nexport const fsMod = process[key]("node:fs");\n',
    "computed process[key]('node:fs') in *.kernel.ts",
  );
  assertOxlintRejects(
    "packages/cloud/src/services/badBuiltin.ts",
    'const key = "getBuiltinModule" as const;\nexport const fsMod = process[key]("node:fs");\n',
    "computed process[key]('node:fs') in production package",
  );
});

test("T09-4 (RT-13 & RT-16): wxtz/no-route-direct-db, no-route-type-assertion, and no-jsdoc-any reject route ctx.db.transaction, helper getDb(ctx).get, route type predicates, JSDoc @template [T=any], and ReturnType<typeof JSON.parse>", () => {
  const routeFile = "packages/cloud/src/runtime/routes/badRoute.ts";

  assertOxlintRejects(
    routeFile,
    "export async function r(ctx: { db: { transaction: (fn: () => Promise<void>) => Promise<void> } }) { await ctx.db.transaction(async () => {}); }\n",
    "ctx.db.transaction(...) in routes/*",
  );
  assertOxlintRejects(
    routeFile,
    'const getDb = (c: { db: { get: (col: string, id: string) => Promise<unknown> } }) => c.db;\nexport async function r(ctx: { db: { get: (col: string, id: string) => Promise<unknown> } }) { return getDb(ctx).get("orders", "1"); }\n',
    "const getDb = c => c.db; getDb(ctx).get(...) in routes/*",
  );
  assertOxlintRejects(
    routeFile,
    'interface Target { a: string }\nfunction isTarget(x: unknown): x is Target { return Boolean(x); }\nexport function r(p: unknown): string { return isTarget(p) ? p.a : ""; }\n',
    "user-defined type predicate `x is T` in routes/*",
  );

  const jsdocFile = "packages/admin/src/badJsdoc.js";
  assertOxlintRejects(
    jsdocFile,
    "/** @template [T=any] */\nexport function id(x) { return x; }\n",
    "JSDoc @template [T=any]",
  );
  assertOxlintRejects(
    jsdocFile,
    "/** @type {ReturnType<typeof JSON.parse>} */\nexport const sneakyAny = null;\n",
    "JSDoc ReturnType<typeof JSON.parse>",
  );
});

test("T09-5 (package-boundary): rejects importing atomicTransitionStateDoc in services/, importing ../../kernel/* in ego/in-page/*, page.evaluate( outside ego/in-page/pageCommon.ts, and value BrowserSession import in writers/", () => {
  assertOxlintRejects(
    "packages/cloud/src/services/badTransitionImport.ts",
    'import { atomicTransitionStateDoc } from "../kit/db.ts";\nexport const ref = atomicTransitionStateDoc;\n',
    "importing atomicTransitionStateDoc in services/",
  );
  assertOxlintRejects(
    "packages/workstation/src/ego/in-page/badKernelImport.ts",
    'import { evaluateCancelPickupAfterState } from "../../kernel/dispatchReship.kernel.ts";\nexport const ref = evaluateCancelPickupAfterState;\n',
    "importing ../../kernel/* inside ego/in-page/*",
  );
  assertOxlintRejects(
    "packages/workstation/src/ego/badEvalCall.ts",
    "export async function run(page: { evaluate: (fn: () => number) => Promise<number> }) { return page.evaluate(() => 1); }\n",
    "AST page.evaluate( outside ego/in-page/pageCommon.ts",
  );
  assertOxlintRejects(
    "packages/workstation/src/ego/badEvalSnippet.ts",
    "export const script = `const title = await page.evaluate(() => document.title);`;\n",
    "snippet page.evaluate( outside ego/in-page/pageCommon.ts",
  );
  assertOxlintRejects(
    "packages/workstation/src/writers/badSessionImport.ts",
    'import { BrowserSession } from "../browserSession.ts";\nexport const ref = BrowserSession;\n',
    "value import BrowserSession in writers/",
  );

  const okPageCommon = runOxlintSingleFixture(
    "packages/workstation/src/ego/in-page/pageCommon.ts",
    "export function evalInPage(fnExpr: string): string { return `page.evaluate(${fnExpr})`; }\n",
  );
  assert.equal(okPageCommon.status, 0, `Expected pageCommon.ts to allow page.evaluate, got: ${okPageCommon.output}`);

  const okWriterType = runOxlintSingleFixture(
    "packages/workstation/src/writers/okSessionType.ts",
    'import type { BrowserSession } from "../browserSession.ts";\nexport type SessionRef = BrowserSession;\n',
  );
  assert.equal(okWriterType.status, 0, `Expected type-only BrowserSession import in writers/ to pass, got: ${okWriterType.output}`);
});

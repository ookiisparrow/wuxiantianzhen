import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  assertNoUndeclaredBareImports,
  collectBarrelNamedImports,
  pruneUnreachableCloudModules,
  rewriteImports,
} from "../../../../scripts/build-cloud.mjs";

test("PR-31 scanner edge cases: interpolated templates, import methods, import attributes, multi-var exports, star-as exports, circular star exports, and undeclared bare imports", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pr31-scanner-"));
  const sharedRel = ["..", "shared"].join("/");
  try {
    const tplDir = path.join(tmpDir, "interpolated-template-dyn");
    fs.mkdirSync(path.join(tplDir, "cloud"), { recursive: true });
    const tplEntry = path.join(tplDir, "entry.mjs");
    const tplConsumer = path.join(tplDir, "cloud/consumer.mjs");
    const tplDep = path.join(tplDir, "cloud/dep.mjs");
    fs.writeFileSync(tplEntry, 'export { load } from "./cloud/consumer.mjs";\n', "utf8");
    fs.writeFileSync(
      tplConsumer,
      "export async function load(name = 'dep') { return (await import(`./${name}.mjs`)).VAL; }\n",
      "utf8",
    );
    fs.writeFileSync(tplDep, "export const VAL = 42;\n", "utf8");
    assert.equal(collectBarrelNamedImports(tplDir, [tplEntry, tplConsumer]), null);
    assert.deepEqual(pruneUnreachableCloudModules(tplDir, tplEntry), []);
    assert.equal(fs.existsSync(tplDep), true);
    const tplLoaded = (await import(pathToFileURL(tplEntry).href)) as { load: () => Promise<number> };
    assert.equal(await tplLoaded.load(), 42);

    const methodDir = path.join(tmpDir, "object-and-class-method-named-import");
    fs.mkdirSync(path.join(methodDir, "cloud"), { recursive: true });
    const methodEntry = path.join(methodDir, "entry.mjs");
    const methodConsumer = path.join(methodDir, "cloud/consumer.mjs");
    const methodDead = path.join(methodDir, "cloud/dead.mjs");
    fs.writeFileSync(methodEntry, 'export { run } from "./cloud/consumer.mjs";\n', "utf8");
    fs.writeFileSync(
      methodConsumer,
      'const obj = { import(x) { return x + 1; } };\nclass C { import(x) { return x + 2; } }\nexport function run() { return obj.import(19) + new C().import(20); }\n',
      "utf8",
    );
    fs.writeFileSync(methodDead, "export const DEAD = 0;\n", "utf8");
    assert.deepEqual(pruneUnreachableCloudModules(methodDir, methodEntry), ["cloud/dead.mjs"]);
    assert.equal(fs.existsSync(methodDead), false);
    const methodLoaded = (await import(pathToFileURL(methodEntry).href)) as { run: () => number };
    assert.equal(methodLoaded.run(), 42);

    const blockDynDir = path.join(tmpDir, "dynamic-import-before-block-statement");
    fs.mkdirSync(path.join(blockDynDir, "cloud"), { recursive: true });
    const blockEntry = path.join(blockDynDir, "entry.mjs");
    const blockConsumer = path.join(blockDynDir, "cloud/consumer.mjs");
    const blockDep = path.join(blockDynDir, "cloud/dep.mjs");
    const blockDead = path.join(blockDynDir, "cloud/dead.mjs");
    fs.writeFileSync(blockEntry, 'export { load } from "./cloud/consumer.mjs";\n', "utf8");
    fs.writeFileSync(
      blockConsumer,
      'export async function load() {\n  import("./dep.mjs")\n  { const x = 1; void x; }\n  return await globalThis.__pr31ScanReady;\n}\n',
      "utf8",
    );
    fs.writeFileSync(blockDep, "globalThis.__pr31ScanResolve?.(42);\nexport const KEEP = 42;\n", "utf8");
    fs.writeFileSync(blockDead, "export const DEAD = 0;\n", "utf8");
    assert.deepEqual(pruneUnreachableCloudModules(blockDynDir, blockEntry), ["cloud/dead.mjs"]);
    assert.equal(fs.existsSync(blockDep), true);
    assert.equal(fs.existsSync(blockDead), false);
    const g = globalThis as Record<string, unknown>;
    let scanTimer: ReturnType<typeof setTimeout> | null = null;
    g.__pr31ScanReady = new Promise<number>((resolve, reject) => {
      scanTimer = setTimeout(() => reject(new Error("dynamic-import-before-block timed out")), 5000);
      g.__pr31ScanResolve = (v: number) => {
        if (scanTimer) clearTimeout(scanTimer);
        resolve(v);
      };
    });
    try {
      const blockLoaded = (await import(pathToFileURL(blockEntry).href)) as { load: () => Promise<number> };
      assert.equal(await blockLoaded.load(), 42);
    } finally {
      if (scanTimer) clearTimeout(scanTimer);
      delete g.__pr31ScanReady;
      delete g.__pr31ScanResolve;
    }

    const escExportDir = path.join(tmpDir, "escaped-export-ident-fail-closed");
    fs.mkdirSync(path.join(escExportDir, "cloud"), { recursive: true });
    fs.mkdirSync(path.join(escExportDir, "shared"), { recursive: true });
    const eeEntry = path.join(escExportDir, "entry.mjs");
    const eeConsumer = path.join(escExportDir, "cloud/consumer.mjs");
    const eeShared = path.join(escExportDir, "shared/index.mjs");
    const eeMod = path.join(escExportDir, "shared/mod.mjs");
    const eeDead = path.join(escExportDir, "shared/dead.mjs");
    fs.writeFileSync(eeEntry, 'export { val } from "./cloud/consumer.mjs";\n', "utf8");
    fs.writeFileSync(eeConsumer, `import { ONLY } from "${sharedRel}/index.mjs";\nexport const val = ONLY;\n`, "utf8");
    fs.writeFileSync(eeShared, 'export * from "./mod.mjs";\nexport * from "./dead.mjs";\n', "utf8");
    fs.writeFileSync(eeMod, "export const \\u004fNLY = 42;\n", "utf8");
    fs.writeFileSync(eeDead, "export const DEAD = 0;\n", "utf8");
    assert.deepEqual(pruneUnreachableCloudModules(escExportDir, eeEntry), ["shared/dead.mjs"]);
    assert.equal(fs.existsSync(eeMod), true);
    assert.equal(fs.existsSync(eeDead), false);
    const eeLoaded = (await import(pathToFileURL(eeEntry).href)) as { val: number };
    assert.equal(eeLoaded.val, 42);

    const attrDir = path.join(tmpDir, "import-attributes-fail-closed");
    fs.mkdirSync(path.join(attrDir, "cloud"), { recursive: true });
    const attrEntry = path.join(attrDir, "entry.mjs");
    const attrConsumer = path.join(attrDir, "cloud/consumer.mjs");
    const attrDep = path.join(attrDir, "cloud/dep.mjs");
    fs.writeFileSync(attrEntry, 'export { x } from "./cloud/consumer.mjs";\n', "utf8");
    fs.writeFileSync(attrConsumer, 'import data from "./data.json" with { type: "json" };\nexport const x = data;\n', "utf8");
    fs.writeFileSync(attrDep, "export const KEEP = 1;\n", "utf8");
    assert.equal(collectBarrelNamedImports(attrDir, [attrEntry, attrConsumer]), null);
    assert.deepEqual(pruneUnreachableCloudModules(attrDir, attrEntry), []);
    assert.equal(fs.existsSync(attrDep), true);

    const multiVarDir = path.join(tmpDir, "barrel-multivar-and-star-as");
    fs.mkdirSync(path.join(multiVarDir, "cloud"), { recursive: true });
    fs.mkdirSync(path.join(multiVarDir, "shared"), { recursive: true });
    const mvEntry = path.join(multiVarDir, "entry.mjs");
    const mvConsumer = path.join(multiVarDir, "cloud/consumer.mjs");
    const mvShared = path.join(multiVarDir, "shared/index.mjs");
    const mvVars = path.join(multiVarDir, "shared/vars.mjs");
    const mvNsHolder = path.join(multiVarDir, "shared/nsHolder.mjs");
    const mvSub = path.join(multiVarDir, "shared/sub.mjs");
    const mvDead = path.join(multiVarDir, "shared/dead.mjs");
    fs.writeFileSync(mvEntry, 'export { total } from "./cloud/consumer.mjs";\n', "utf8");
    fs.writeFileSync(
      mvConsumer,
      `import { B, ns } from "${sharedRel}/index.mjs"\nexport const total = B + ns.C\n`,
      "utf8",
    );
    fs.writeFileSync(
      mvShared,
      'export * from "./vars.mjs";\nexport * from "./nsHolder.mjs";\nexport * from "./dead.mjs";\n',
      "utf8",
    );
    fs.writeFileSync(mvVars, "export const A = 1, B = 20\nexport const EXTRA = 99\n", "utf8");
    fs.writeFileSync(mvNsHolder, 'export * as ns from "./sub.mjs"\n', "utf8");
    fs.writeFileSync(mvSub, "export const C = 22\n", "utf8");
    fs.writeFileSync(mvDead, "export const DEAD = 0\n", "utf8");
    assert.deepEqual(pruneUnreachableCloudModules(multiVarDir, mvEntry), ["shared/dead.mjs"]);
    assert.equal(fs.existsSync(mvVars), true);
    assert.equal(fs.existsSync(mvSub), true);
    assert.equal(fs.existsSync(mvDead), false);
    const mvLoaded = (await import(pathToFileURL(mvEntry).href)) as { total: number };
    assert.equal(mvLoaded.total, 42);

    const cycleDir = path.join(tmpDir, "barrel-circular-star-export");
    fs.mkdirSync(path.join(cycleDir, "cloud"), { recursive: true });
    fs.mkdirSync(path.join(cycleDir, "shared"), { recursive: true });
    const cyEntry = path.join(cycleDir, "entry.mjs");
    const cyConsumer = path.join(cycleDir, "cloud/consumer.mjs");
    const cyShared = path.join(cycleDir, "shared/index.mjs");
    const cyA = path.join(cycleDir, "shared/a.mjs");
    const cyB = path.join(cycleDir, "shared/b.mjs");
    const cyDead = path.join(cycleDir, "shared/dead.mjs");
    fs.writeFileSync(cyEntry, 'export { val } from "./cloud/consumer.mjs";\n', "utf8");
    fs.writeFileSync(cyConsumer, `import { FROM_A } from "${sharedRel}/index.mjs";\nexport const val = FROM_A;\n`, "utf8");
    fs.writeFileSync(cyShared, 'export * from "./a.mjs";\nexport * from "./b.mjs";\nexport * from "./dead.mjs";\n', "utf8");
    fs.writeFileSync(cyA, 'export * from "./b.mjs";\nexport const FROM_A = 42;\n', "utf8");
    fs.writeFileSync(cyB, 'export * from "./a.mjs";\nexport const FROM_B = 7;\n', "utf8");
    fs.writeFileSync(cyDead, "export const DEAD = 0;\n", "utf8");
    assert.deepEqual(pruneUnreachableCloudModules(cycleDir, cyEntry), ["shared/dead.mjs"]);
    assert.equal(fs.existsSync(cyA), true);
    assert.equal(fs.existsSync(cyB), true);
    assert.equal(fs.existsSync(cyDead), false);
    const cyLoaded = (await import(pathToFileURL(cyEntry).href)) as { val: number };
    assert.equal(cyLoaded.val, 42);

    const bareDir = path.join(tmpDir, "undeclared-bare-unresolvable");
    fs.mkdirSync(bareDir, { recursive: true });
    fs.writeFileSync(
      path.join(bareDir, "attr.mjs"),
      'import data from "undeclared-attr-pkg" with { type: "json" };\nexport const x = data;\n',
      "utf8",
    );
    assert.throws(
      () => assertNoUndeclaredBareImports(bareDir, {}),
      /undeclared-attr-pkg/,
    );

    fs.rmSync(path.join(bareDir, "attr.mjs"));
    fs.writeFileSync(
      path.join(bareDir, "esc.mjs"),
      'import "undeclared\\u002dpkg";\n',
      "utf8",
    );
    assert.throws(
      () => assertNoUndeclaredBareImports(bareDir, {}),
      /escaped specifier/,
    );

    fs.rmSync(path.join(bareDir, "esc.mjs"));
    fs.writeFileSync(
      path.join(bareDir, "ok.mjs"),
      'import fs from "node:fs";\nimport data from "declared-pkg" with { type: "json" };\nimport "./local.mjs";\nexport const ok = [fs, data];\n',
      "utf8",
    );
    assert.doesNotThrow(() => assertNoUndeclaredBareImports(bareDir, { "declared-pkg": "^1.0.0" }));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PR-33 review regressions: import.meta multi-var export, spread/paren dynamic smoke check, escaped Unicode property keys, parenthesized escaped bare imports, and exact V8 ESM validation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pr33-regressions-"));
  const sharedRel = ["..", "shared"].join("/");
  const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
  try {
    const metaDir = path.join(tmpDir, "import-meta-comma-export");
    fs.mkdirSync(path.join(metaDir, "cloud"), { recursive: true });
    fs.mkdirSync(path.join(metaDir, "shared"), { recursive: true });
    const metaEntry = path.join(metaDir, "entry.mjs");
    fs.writeFileSync(metaEntry, 'export { val } from "./cloud/consumer.mjs";\n', "utf8");
    fs.writeFileSync(
      path.join(metaDir, "cloud/consumer.mjs"),
      `import { B } from "${sharedRel}/index.mjs";\nexport const val = B;\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(metaDir, "shared/index.mjs"),
      'export * from "./metaMod.mjs";\nexport * from "./localAfterAsi.mjs";\nexport * from "./dead.mjs";\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(metaDir, "shared/metaMod.mjs"),
      "export const A = import.meta.url, B = 42;\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(metaDir, "shared/localAfterAsi.mjs"),
      "export const X = 1\nconst LOCAL_ONLY = 2, NOT_EXPORTED = 3\nexport const Y = 4;\n",
      "utf8",
    );
    fs.writeFileSync(path.join(metaDir, "shared/dead.mjs"), "export const DEAD = 0;\n", "utf8");
    assert.deepEqual(pruneUnreachableCloudModules(metaDir, metaEntry), [
      "shared/dead.mjs",
      "shared/localAfterAsi.mjs",
    ]);
    assert.equal(fs.existsSync(path.join(metaDir, "shared/metaMod.mjs")), true);
    const metaLoaded = (await import(pathToFileURL(metaEntry).href)) as { val: number };
    assert.equal(metaLoaded.val, 42);

    const unicodeKeyDir = path.join(tmpDir, "unicode-escaped-prop-key");
    fs.mkdirSync(path.join(unicodeKeyDir, "cloud"), { recursive: true });
    const uEntry = path.join(unicodeKeyDir, "entry.mjs");
    fs.writeFileSync(uEntry, 'export { cfg } from "./cloud/mod.mjs";\n', "utf8");
    fs.writeFileSync(
      path.join(unicodeKeyDir, "cloud/mod.mjs"),
      "export const cfg = { \\u0064efault: 42 };\nexport class Box { a = (() => 1)()\n\\u0064efault = 42; }\n",
      "utf8",
    );
    fs.writeFileSync(path.join(unicodeKeyDir, "cloud/dead.mjs"), "export const DEAD = 0;\n", "utf8");
    assert.deepEqual(pruneUnreachableCloudModules(unicodeKeyDir, uEntry), ["cloud/dead.mjs"]);
    assert.doesNotThrow(() => assertNoUndeclaredBareImports(unicodeKeyDir, {}));
    const uLoaded = (await import(pathToFileURL(uEntry).href)) as { cfg: { default: number } };
    assert.equal(uLoaded.cfg.default, 42);
    const boxMod = (await import(pathToFileURL(path.join(unicodeKeyDir, "cloud/mod.mjs")).href)) as {
      Box: new () => { default: number };
    };
    assert.equal(new boxMod.Box().default, 42);

    const parenBareDir = path.join(tmpDir, "paren-escaped-bare");
    fs.mkdirSync(parenBareDir, { recursive: true });
    for (const [label, src] of [
      ["paren-esc", 'export const f = () => import(("missing\\u002dpkg"));\n'],
      ["double-paren-esc-opts", 'export const f = () => import((("missing\\u002dpkg")), {});\n'],
    ] as const) {
      const d = path.join(parenBareDir, label);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "mod.mjs"), src, "utf8");
      assert.throws(
        () => assertNoUndeclaredBareImports(d, {}),
        /missing-pkg \(escaped specifier\)/,
        `${label} must reject parenthesized escaped bare package`,
      );
    }

    const invalidEsmDir = path.join(tmpDir, "invalid-esm-v8-check");
    fs.mkdirSync(invalidEsmDir, { recursive: true });
    for (const [label, src] of [
      ["dup-named-export", "export const x = 1;\nexport const x = 2;\n"],
      ["dup-default-export", "export default 1;\nexport default 2;\n"],
      ["undeclared-local-export", "export { doesNotExist };\n"],
    ] as const) {
      const d = path.join(invalidEsmDir, label);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "bad.mjs"), src, "utf8");
      assert.throws(
        () => assertNoUndeclaredBareImports(d, {}),
        /Cloud bundle contains unparseable ESM module: bad\.mjs/,
        `${label} must be rejected by V8 SourceTextModule`,
      );
    }

    const smokeMod = (await import(pathToFileURL(path.join(rootDir, "scripts/smoke-cloud-artifact.mjs")).href)) as {
      smokeCloudArtifact: (outDir?: string, opts?: { maxColdStartMs?: number }) => Promise<{ ok: boolean }>;
    };
    const smokeBaseDir = path.join(tmpDir, "smoke-spread-and-paren");
    fs.mkdirSync(smokeBaseDir, { recursive: true });
    fs.writeFileSync(path.join(smokeBaseDir, "package.json"), '{"name":"t","private":true}\n', "utf8");
    fs.writeFileSync(
      path.join(smokeBaseDir, "entry.mjs"),
      'export const doctor = async () => ({ ok: true });\nexport const main = async () => ({ ok: true, data: { ok: true, collections: 1 } });\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(smokeBaseDir, "index.js"),
      '"use strict";\nexports.main = async () => ({ ok: true, data: { ok: true, collections: 1 } });\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(smokeBaseDir, "ok_method.mjs"),
      "export const o = { import(x) { return x; } };\nexport const cfg = { \\u0064efault: 42 };\n",
      "utf8",
    );
    assert.equal((await smokeMod.smokeCloudArtifact(smokeBaseDir, { maxColdStartMs: 500 })).ok, true);

    const spreadFile = path.join(smokeBaseDir, "spread_missing.mjs");
    fs.writeFileSync(spreadFile, 'export const load = () => ({ ...import("./missing.mjs") });\n', "utf8");
    await assert.rejects(
      () => smokeMod.smokeCloudArtifact(smokeBaseDir, { maxColdStartMs: 500 }),
      /dynamic import target missing.*spread_missing\.mjs -> \.\/missing\.mjs/s,
    );
    fs.rmSync(spreadFile);

    const parenFile = path.join(smokeBaseDir, "paren_missing.mjs");
    fs.writeFileSync(parenFile, 'export const load = () => import(("./missing_paren\\u002emjs"));\n', "utf8");
    await assert.rejects(
      () => smokeMod.smokeCloudArtifact(smokeBaseDir, { maxColdStartMs: 500 }),
      /dynamic import target missing.*paren_missing\.mjs -> \.\/missing_paren\.mjs/s,
    );

    const rawJs = [
      'const msg = \'loaded from "./keep-string.ts" and "@wxtz/shared"\';',
      'do {} while (false) import "./asi_dep.ts";',
      'export const a = () => import(/* comment */ "./comment_dep.ts");',
      'export const b = () => import(`./tpl_dep.ts`);',
      'export const c = () => import(("@wxtz/shared"));',
      'export { msg };',
    ].join("\n");
    const rewritten = rewriteImports(rawJs, 1);
    assert.ok(rewritten.includes('\'loaded from "./keep-string.ts" and "@wxtz/shared"\''), rewritten);
    assert.ok(rewritten.includes('import "./asi_dep.mjs";'), rewritten);
    assert.ok(rewritten.includes('import(/* comment */ "./comment_dep.mjs")'), rewritten);
    assert.ok(rewritten.includes("import(`./tpl_dep.mjs`)"), rewritten);
    assert.ok(rewritten.includes(`import(("${sharedRel}/index.mjs"))`), rewritten);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("compactCloudJs removes safe same-line punctuation spaces while preserving JS edge semantics and failing closed on parse error", async () => {
  const { compactCloudJs } = (await import(pathToFileURL(path.resolve("scripts/cloud-minify.mjs")).href)) as {
    compactCloudJs: (src: string, opts?: { isDivisionAt?: unknown; canParse?: (code: string) => boolean }) => string;
  };
  const sample = [
    "export const calc = (a, b) => a + +b - -1;",
    "export const numStr = () => 1 .toString();",
    "export const divRe = (x) => x / /foo/g.source.length;",
    "export const retRe = () => { return /abc/i; };",
    "export const tpl = (a, b) => `hi ${a + b} bye`;",
    "export class Box { #v = 1; has(o) { return #v in o; } }",
    "export const obj = { a: 1, b: [2, 3] };",
  ].join("\n");

  const out = compactCloudJs(sample);
  assert.ok(out.length < sample.length, `expected compaction: ${out.length} < ${sample.length}`);
  assert.ok(out.includes("a + +b - -1") || out.includes("a+ +b- -1"), `must not merge unary +/-: ${out}`);
  assert.ok(!out.includes("++") && !out.includes("--"), `must never emit ++/--: ${out}`);
  assert.ok(out.includes("1 .toString()"), `must keep space before dot on integer literal: ${out}`);
  assert.ok(out.includes("/ /foo/g"), `must not merge division slash with regex: ${out}`);
  assert.ok(out.includes("return /abc/i"), `must keep space before regex after return: ${out}`);
  assert.ok(out.includes("`hi ${a+b} bye`"), `must preserve template literal segments: ${out}`);
  assert.ok(out.includes("return #v in o"), `must keep private_ident spacing: ${out}`);
  assert.ok(out.includes("{a:1,b:[2,3]}"), `must compact delimiter spaces: ${out}`);

  const fallback = compactCloudJs(sample, { canParse: () => false });
  assert.ok(fallback.includes("export const obj = { a: 1, b: [2, 3] };"), "canParse=false must fall back to compactJsWhitespace");
});

test("PR-03: build-cloud rewrites declared @wxtz/shared subpaths (static & dynamic), prunes unused exports, smokes cleanly, and fails closed on undeclared subpaths", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pr03-subpath-"));
  const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
  try {
    const sampleJs = [
      'import { AppError, ERROR_CODES } from "@wxtz/shared/errors";',
      'import { MAIN_WORKTREE_PORTS } from "@wxtz/shared/worktreePorts";',
      'export { ERROR_CODES as CODES } from "@wxtz/shared/errors?v=1";',
      'export const loadDyn = () => import("@wxtz/shared/errors");',
      'export const loadTpl = () => import(`@wxtz/shared/errors`);',
      'export const loadParen = () => import(("@wxtz/shared/errors"));',
      'export const literal = \'mention "@wxtz/shared/errors" in string\';',
      'export { AppError, ERROR_CODES, MAIN_WORKTREE_PORTS };',
    ].join("\n");
    const rewrittenD0 = rewriteImports(sampleJs, 0);
    assert.ok(rewrittenD0.includes('from "./shared/errors.mjs";'), rewrittenD0);
    assert.ok(rewrittenD0.includes('from "./shared/worktreePorts.mjs";'), rewrittenD0);

    const sharedD2 = ["..", "..", "shared"].join("/");
    const rewrittenD2 = rewriteImports(sampleJs, 2);
    assert.ok(rewrittenD2.includes(`from "${sharedD2}/errors.mjs";`), rewrittenD2);
    assert.ok(rewrittenD2.includes(`from "${sharedD2}/worktreePorts.mjs";`), rewrittenD2);
    assert.ok(rewrittenD2.includes(`from "${sharedD2}/errors.mjs?v=1";`), rewrittenD2);
    assert.ok(rewrittenD2.includes(`import("${sharedD2}/errors.mjs")`), rewrittenD2);
    assert.ok(rewrittenD2.includes(`import(\`${sharedD2}/errors.mjs\`)`), rewrittenD2);
    assert.ok(rewrittenD2.includes(`import(("${sharedD2}/errors.mjs"))`), rewrittenD2);
    assert.ok(rewrittenD2.includes('\'mention "@wxtz/shared/errors" in string\''), rewrittenD2);

    const undeclaredJs = 'import { COLLECTIONS } from "@wxtz/shared/collections";\nexport const c = COLLECTIONS;\n';
    const undeclaredRewritten = rewriteImports(undeclaredJs, 1);
    assert.ok(undeclaredRewritten.includes('"@wxtz/shared/collections"'), undeclaredRewritten);
    const badBundleDir = path.join(tmpDir, "bad-undeclared");
    fs.mkdirSync(path.join(badBundleDir, "cloud"), { recursive: true });
    fs.writeFileSync(path.join(badBundleDir, "cloud/bad.mjs"), undeclaredRewritten, "utf8");
    assert.throws(() => assertNoUndeclaredBareImports(badBundleDir, {}), /@wxtz\/shared\/collections/);

    const bundleDir = path.join(tmpDir, "good-subpath-bundle");
    fs.mkdirSync(path.join(bundleDir, "cloud/kit"), { recursive: true });
    fs.mkdirSync(path.join(bundleDir, "shared"), { recursive: true });
    fs.writeFileSync(path.join(bundleDir, "package.json"), '{"name":"t","private":true}\n', "utf8");
    fs.writeFileSync(
      path.join(bundleDir, "shared/errors.mjs"),
      'export const ERROR_CODES = { VALIDATION_ERROR: "VALIDATION_ERROR" };\nexport class AppError extends Error { constructor(c, m) { super(m); this.code = c; } }\n',
      "utf8",
    );
    fs.writeFileSync(path.join(bundleDir, "shared/worktreePorts.mjs"), "export const DEAD_PORT = 3880;\n", "utf8");
    fs.writeFileSync(path.join(bundleDir, "shared/unused.mjs"), "export const UNUSED = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(bundleDir, "shared/index.mjs"),
      'export * from "./errors.mjs";\nexport * from "./unused.mjs";\nexport const ROOT_TAG = "ok";\n',
      "utf8",
    );
    const consumerSrc = [
      'import { ROOT_TAG } from "@wxtz/shared";',
      'import { AppError, ERROR_CODES } from "@wxtz/shared/errors";',
      'export async function run() {',
      '  const dyn = await import("@wxtz/shared/errors");',
      '  const err = new AppError(ERROR_CODES.VALIDATION_ERROR, "bad");',
      '  return { root: ROOT_TAG, same: dyn.AppError === AppError, code: err.code };',
      '}',
    ].join("\n");
    fs.writeFileSync(path.join(bundleDir, "cloud/kit/consumer.mjs"), rewriteImports(consumerSrc, 2), "utf8");
    const entryFile = path.join(bundleDir, "entry.mjs");
    fs.writeFileSync(
      entryFile,
      'import { run } from "./cloud/kit/consumer.mjs";\nexport const doctor = async () => ({ ok: true });\nexport const main = async () => ({ ok: true, data: { ok: true, collections: 30, probe: await run() } });\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(bundleDir, "index.js"),
      '"use strict";\nexports.main = async () => (await import("./entry.mjs")).main();\n',
      "utf8",
    );

    const pruned = pruneUnreachableCloudModules(bundleDir, entryFile);
    assert.deepEqual(pruned, ["shared/unused.mjs", "shared/worktreePorts.mjs"]);
    assert.equal(fs.existsSync(path.join(bundleDir, "shared/errors.mjs")), true);
    assert.equal(fs.readFileSync(path.join(bundleDir, "shared/index.mjs"), "utf8").includes("./errors.mjs"), false);
    assert.equal(fs.existsSync(path.join(bundleDir, "shared/unused.mjs")), false);
    assert.equal(fs.existsSync(path.join(bundleDir, "shared/worktreePorts.mjs")), false);
    assert.doesNotThrow(() => assertNoUndeclaredBareImports(bundleDir, {}));

    const smokeMod = (await import(pathToFileURL(path.join(rootDir, "scripts/smoke-cloud-artifact.mjs")).href)) as {
      smokeCloudArtifact: (outDir?: string, opts?: { maxColdStartMs?: number }) => Promise<{ ok: boolean; collections: number | null }>;
    };
    const smokeRes = await smokeMod.smokeCloudArtifact(bundleDir, { maxColdStartMs: 500 });
    assert.equal(smokeRes.ok, true);
    assert.equal(smokeRes.collections, 30);

    const entryMod = (await import(pathToFileURL(entryFile).href)) as {
      main: () => Promise<{ ok: boolean; data: { probe: { root: string; same: boolean; code: string } } }>;
    };
    const out = await entryMod.main();
    assert.deepEqual(out.data.probe, { root: "ok", same: true, code: "VALIDATION_ERROR" });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

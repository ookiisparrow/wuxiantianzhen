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

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertNoBlacklistedBundleInputs,
  assertNoUndeclaredBareImports,
  buildCloudArtifact,
} from "../../../../scripts/build-cloud.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

test("BP10-01 esbuild guards: blocks undeclared bare packages, escaped specifiers, undeclared @wxtz/shared subpaths, and blacklisted modules", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp10-01-build-"));
  try {
    const bareDir = path.join(tmpDir, "bare");
    fs.mkdirSync(bareDir, { recursive: true });
    for (const [label, src] of [
      ["attr", 'import data from "undeclared-attr-pkg" with { type: "json" };\nexport const x = data;\n'],
      ["esc", 'import "undeclared\\u002dpkg";\n'],
      ["paren-esc", 'export const f = () => import(("missing\\u002dpkg"));\n'],
      ["tpl-dyn", "export const f = () => import(`missing-tpl-pkg`);\n"],
      ["opts-dyn", 'export const f = () => import("missing-opts-pkg", {});\n'],
    ] as const) {
      const d = path.join(bareDir, label);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "mod.mjs"), src, "utf8");
      assert.throws(
        () => assertNoUndeclaredBareImports(d, {}),
        /undeclared bare package/,
        `${label} must reject undeclared bare package`,
      );
    }

    const okDir = path.join(bareDir, "ok");
    fs.mkdirSync(okDir, { recursive: true });
    fs.writeFileSync(
      path.join(okDir, "ok.mjs"),
      'import fs from "node:fs";\nimport data from "declared-pkg" with { type: "json" };\nimport "./local.mjs";\nexport const ok = [fs, data];\n',
      "utf8",
    );
    assert.doesNotThrow(() => assertNoUndeclaredBareImports(okDir, { "declared-pkg": "^1.0.0" }));

    assert.throws(
      () =>
        assertNoBlacklistedBundleInputs(
          {
            inputs: { "packages/cloud/src/kit/inMemoryDb.ts": {} },
            outputs: {},
          },
          ROOT,
        ),
      /inMemoryDb\.ts/,
    );
    assert.throws(
      () =>
        assertNoBlacklistedBundleInputs(
          {
            inputs: {},
            outputs: {
              "dist/entry.mjs": {
                inputs: { "packages/shared/src/doudian/csvParsers.ts": { bytesInOutput: 120 } },
              },
            },
          },
          ROOT,
        ),
      /csvParsers\.ts/,
    );
    assert.throws(
      () =>
        assertNoBlacklistedBundleInputs(
          {
            inputs: { "node_modules/fast-check/lib/index.js": {} },
            outputs: {
              "dist/entry.mjs": {
                inputs: { "node_modules/fast-check/lib/index.js": { bytesInOutput: 64 } },
              },
            },
          },
          ROOT,
        ),
      /undeclared node_modules/,
    );
    assert.doesNotThrow(() =>
      assertNoBlacklistedBundleInputs(
        {
          inputs: {
            "packages/shared/src/doudian/csvParsers.ts": {},
            "node_modules/fast-check/lib/index.js": {},
          },
          outputs: {
            "dist/entry.mjs": {
              inputs: {
                "packages/shared/src/doudian/csvParsers.ts": { bytesInOutput: 0 },
                "node_modules/fast-check/lib/index.js": { bytesInOutput: 0 },
              },
            },
          },
        },
        ROOT,
      ),
    );

    const badParseDir = path.join(bareDir, "bad-parse");
    fs.mkdirSync(badParseDir, { recursive: true });
    fs.writeFileSync(path.join(badParseDir, "broken.mjs"), "export const x = ;\n", "utf8");
    assert.throws(
      () => assertNoUndeclaredBareImports(badParseDir, {}),
      /bare-import scan failed.*unparseable module/s,
    );

    const badDynDir = path.join(bareDir, "bad-dyn");
    fs.mkdirSync(badDynDir, { recursive: true });
    fs.writeFileSync(path.join(badDynDir, "dyn.mjs"), "export const load = (p) => import(p);\n", "utf8");
    assert.throws(
      () => assertNoUndeclaredBareImports(badDynDir, {}),
      /bare-import scan failed.*unresolvable dynamic import/s,
    );

    const badSubpathEntry = path.join(tmpDir, "bad_subpath.ts");
    const badSubpathOut = path.join(tmpDir, "out_subpath");
    fs.writeFileSync(
      badSubpathEntry,
      'import { COLLECTIONS } from "@wxtz/shared/notDeclared";\nexport const doctor = async () => ({ ok: true, collections: COLLECTIONS });\nexport const main = doctor;\n',
      "utf8",
    );
    assert.throws(
      () => buildCloudArtifact({ entryFile: badSubpathEntry, outDir: badSubpathOut }),
      /Could not resolve.*@wxtz\/shared\/notDeclared/,
    );

    const badInMemEntry = path.join(tmpDir, "bad_inmem.ts");
    const badInMemOut = path.join(tmpDir, "out_inmem");
    fs.writeFileSync(
      badInMemEntry,
      `import { InMemoryDb } from ${JSON.stringify(path.join(ROOT, "packages/cloud/src/kit/inMemoryDb.ts"))};\nexport const doctor = async () => ({ ok: Boolean(new InMemoryDb()), collections: 30 });\nexport const main = async () => ({ ok: true, data: await doctor() });\n`,
      "utf8",
    );
    assert.throws(() => buildCloudArtifact({ entryFile: badInMemEntry, outDir: badInMemOut }), /inMemoryDb\.ts/);

    const badMockEntry = path.join(tmpDir, "bad_mock.ts");
    const badMockOut = path.join(tmpDir, "out_mock");
    fs.writeFileSync(
      badMockEntry,
      `import { createMockExternalPorts } from ${JSON.stringify(path.join(ROOT, "packages/cloud/src/ports/mockPorts.ts"))};\nexport const doctor = async () => ({ ok: Boolean(createMockExternalPorts()), collections: 30 });\nexport const main = async () => ({ ok: true, data: await doctor() });\n`,
      "utf8",
    );
    assert.throws(() => buildCloudArtifact({ entryFile: badMockEntry, outDir: badMockOut }), /mockPorts\.ts/);

    const badReqEntry = path.join(tmpDir, "bad_req.ts");
    const badReqOut = path.join(tmpDir, "out_req");
    fs.writeFileSync(
      badReqEntry,
      'export const doctor = async () => { try { return require("totally-fake-undeclared-pkg"); } catch { return { ok: true, collections: 30 }; } };\nexport const main = async () => ({ ok: true, data: await doctor() });\n',
      "utf8",
    );
    assert.throws(() => buildCloudArtifact({ entryFile: badReqEntry, outDir: badReqOut }), /totally-fake-undeclared-pkg/);

    const badCreateReqEntry = path.join(tmpDir, "bad_createreq.ts");
    const badCreateReqOut = path.join(tmpDir, "out_createreq");
    fs.writeFileSync(
      badCreateReqEntry,
      'import { createRequire } from "node:module";\nexport const doctor = async () => ({ ok: Boolean(createRequire), collections: 30 });\nexport const main = async () => ({ ok: true, data: await doctor() });\n',
      "utf8",
    );
    assert.throws(() => buildCloudArtifact({ entryFile: badCreateReqEntry, outDir: badCreateReqOut }), /createRequire/);

    const smokeMod = (await import(pathToFileURL(path.join(ROOT, "scripts/smoke-cloud-artifact.mjs")).href)) as {
      smokeCloudArtifact: (outDir?: string, opts?: { maxColdStartMs?: number }) => Promise<{ ok: boolean }>;
    };
    const smokeBaseDir = path.join(tmpDir, "smoke-blacklist-and-dyn");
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
    assert.equal((await smokeMod.smokeCloudArtifact(smokeBaseDir, { maxColdStartMs: 500 })).ok, true);

    const blackFile = path.join(smokeBaseDir, "inMemoryDb.mjs");
    fs.writeFileSync(blackFile, "export const x = 1;\n", "utf8");
    await assert.rejects(
      () => smokeMod.smokeCloudArtifact(smokeBaseDir, { maxColdStartMs: 500 }),
      /blacklisted non-production module/,
    );
    fs.rmSync(blackFile);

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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

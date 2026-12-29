import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as contractsNamespace from "../contracts/cloudContracts.ts";
import {
  CLOUD_ACTION_META,
  READ_ONLY_WEAVER_ACTIONS as SHARED_READ_ONLY_WEAVER_ACTIONS,
  type CloudActionInput,
  type CloudActionOutput,
  type CloudCallArgs,
  type CloudCallWithOptsArgs,
  type CloudContractMap,
  type SharedCloudActionName,
} from "../contracts/cloudContracts.ts";
import * as sharedNamespace from "../index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const CONTRACTS_DIR = path.join(ROOT, "packages/shared/src/contracts");
const BARREL_PATH = path.join(CONTRACTS_DIR, "cloudContracts.ts");

type JsLexerMod = {
  lexJsTs: (src: string) => { codeNoComments: string };
};

async function loadJsLexer(): Promise<JsLexerMod> {
  const lexerUrl = pathToFileURL(path.join(ROOT, "scripts/audit/js-lexer.mjs")).href;
  return (await import(lexerUrl)) as JsLexerMod;
}

function countFileLines(raw: string): number {
  if (raw.length === 0) return 0;
  return raw.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

function collectContractTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === "__tests__" || entry.name === "__repro__" || entry.name === "node_modules") continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectContractTsFiles(abs));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(abs);
    }
  }
  return out;
}

test("T02-1: cloudContracts.ts barrel is <= 250 lines and every contracts/*.ts file is <= 600 lines", () => {
  assert.equal(fs.existsSync(BARREL_PATH), true, "packages/shared/src/contracts/cloudContracts.ts must exist");
  const barrelLines = countFileLines(fs.readFileSync(BARREL_PATH, "utf8"));
  assert.ok(
    barrelLines <= 250,
    `Expected packages/shared/src/contracts/cloudContracts.ts <= 250 lines, got ${barrelLines}`,
  );

  const contractFiles = collectContractTsFiles(CONTRACTS_DIR);
  assert.ok(contractFiles.length >= 2, "Expected contracts/ to be split into modular domain files");
  const oversized: string[] = [];
  for (const abs of contractFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const lines = countFileLines(fs.readFileSync(abs, "utf8"));
    if (lines > 600) {
      oversized.push(`${rel} (${lines} lines > 600)`);
    }
  }
  assert.deepEqual(oversized, [], `Oversized contract files found: ${oversized.join(", ")}`);
});

test("T02-2: duplicate helpers formatFenToYuanText, normalizeCnPhoneDigits, isWeChatUserCancelError are not exported or defined in contracts/", async () => {
  const { lexJsTs } = await loadJsLexer();
  const forbiddenHelpers = [
    "formatFenToYuanText",
    "normalizeCnPhoneDigits",
    "isWeChatUserCancelError",
  ] as const;

  const contractsExports = contractsNamespace as Record<string, unknown>;
  const sharedExports = sharedNamespace as Record<string, unknown>;

  for (const helper of forbiddenHelpers) {
    assert.equal(
      helper in contractsExports,
      false,
      `cloudContracts.ts must not export duplicate helper ${helper}`,
    );
    assert.equal(
      helper in sharedExports,
      false,
      `@wxtz/shared must not export duplicate helper ${helper}`,
    );
  }

  const hits: string[] = [];
  for (const abs of collectContractTsFiles(CONTRACTS_DIR)) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const code = lexJsTs(fs.readFileSync(abs, "utf8")).codeNoComments;
    for (const helper of forbiddenHelpers) {
      if (new RegExp(`\\b${helper}\\b`).test(code)) {
        hits.push(`${rel}:${helper}`);
      }
    }
  }
  assert.deepEqual(hits, [], `Duplicate helper definitions/references remaining in contracts/: ${hits.join(", ")}`);
});

test("T02-3: mp-weaver sharedPrimitives exports READ_ONLY_WEAVER_ACTIONS matching CLOUD_ACTION_META and mp-weaver/utils/cloud.ts consumes it", async () => {
  const { lexJsTs } = await loadJsLexer();
  const expectedReadOnly = (Object.keys(CLOUD_ACTION_META) as SharedCloudActionName[])
    .filter((k) => CLOUD_ACTION_META[k].domain === "weaver" && CLOUD_ACTION_META[k].readOnly)
    .sort();
  assert.ok(expectedReadOnly.length > 0, "Expected at least 1 readOnly weaver action in CLOUD_ACTION_META");

  const mpPrimPath = path.join(ROOT, "packages/mp-weaver/utils/sharedPrimitives.ts");
  assert.equal(fs.existsSync(mpPrimPath), true, "packages/mp-weaver/utils/sharedPrimitives.ts must exist");
  const mpPrimMod = (await import(pathToFileURL(mpPrimPath).href)) as Record<string, unknown>;
  assert.equal(
    Array.isArray(mpPrimMod.READ_ONLY_WEAVER_ACTIONS),
    true,
    "packages/mp-weaver/utils/sharedPrimitives.ts must export READ_ONLY_WEAVER_ACTIONS array",
  );
  const actualMpReadOnly = [...(mpPrimMod.READ_ONLY_WEAVER_ACTIONS as unknown[])].map(String).sort();
  assert.deepEqual(
    actualMpReadOnly,
    expectedReadOnly,
    "mp-weaver sharedPrimitives READ_ONLY_WEAVER_ACTIONS must exactly match CLOUD_ACTION_META readOnly weaver actions",
  );
  assert.deepEqual(
    [...SHARED_READ_ONLY_WEAVER_ACTIONS].sort(),
    expectedReadOnly,
    "cloudContracts READ_ONLY_WEAVER_ACTIONS must match CLOUD_ACTION_META readOnly weaver actions",
  );

  const mpCloudPath = path.join(ROOT, "packages/mp-weaver/utils/cloud.ts");
  const mpCloudCode = lexJsTs(fs.readFileSync(mpCloudPath, "utf8")).codeNoComments;
  assert.match(
    mpCloudCode,
    /\bimport\s*\{[^}]*\bREAD_ONLY_WEAVER_ACTIONS\b[^}]*\}\s*from\s*["']\.\/sharedPrimitives(?:\.ts)?["']/,
    "packages/mp-weaver/utils/cloud.ts must import READ_ONLY_WEAVER_ACTIONS from ./sharedPrimitives",
  );
  const readOnlyDeclMatch = mpCloudCode.match(/\bconst\s+READ_ONLY_ACTIONS\b[^;\n]*/);
  assert.ok(readOnlyDeclMatch, "packages/mp-weaver/utils/cloud.ts must define READ_ONLY_ACTIONS");
  assert.match(
    readOnlyDeclMatch[0],
    /\bREAD_ONLY_WEAVER_ACTIONS\b/,
    "READ_ONLY_ACTIONS must be initialized from READ_ONLY_WEAVER_ACTIONS",
  );
  assert.equal(
    /["'`](?:weaver|reviewer)\./.test(readOnlyDeclMatch[0]),
    false,
    `READ_ONLY_ACTIONS must not contain hardcoded weaver.*/reviewer.* literals: ${readOnlyDeclMatch[0]}`,
  );
  assert.equal(
    /\[[^[\]]*["'`](?:weaver|reviewer)\.[^[\]]*\]/.test(mpCloudCode),
    false,
    "packages/mp-weaver/utils/cloud.ts must contain 0 hardcoded weaver.*/reviewer.* action literal arrays",
  );
});

test("T02-4: CLOUD_ACTION_META and all registered action contracts remain intact and exported from cloudContracts.ts", () => {
  type AssertAllMetaInContractMap = SharedCloudActionName extends keyof CloudContractMap ? true : never;
  type AssertAllContractMapInMeta = keyof CloudContractMap extends SharedCloudActionName ? true : never;
  type SampleReq = CloudActionInput<"weaver.dashboard">;
  type SampleRes = CloudActionOutput<"weaver.dashboard">;
  type SampleArgs = CloudCallArgs<"weaver.dashboard">;
  type SampleOptsArgs = CloudCallWithOptsArgs<"weaver.dashboard", { silent?: boolean }>;

  const metaInMap: AssertAllMetaInContractMap = true;
  const mapInMeta: AssertAllContractMapInMeta = true;
  const sampleCheck: [SampleReq?, SampleRes?, SampleArgs?, SampleOptsArgs?] = [];
  assert.equal(metaInMap && mapInMeta && Array.isArray(sampleCheck), true);

  const actionKeys = Object.keys(CLOUD_ACTION_META) as SharedCloudActionName[];
  assert.ok(actionKeys.length >= 100, `Expected >= 100 registered actions in CLOUD_ACTION_META, got ${actionKeys.length}`);
  assert.equal(new Set(actionKeys).size, actionKeys.length, "CLOUD_ACTION_META keys must be unique");
  for (const key of actionKeys) {
    const entry = CLOUD_ACTION_META[key];
    assert.equal(typeof entry.domain, "string", `Missing domain on CLOUD_ACTION_META[${key}]`);
    assert.equal(typeof entry.readOnly, "boolean", `Missing readOnly boolean on CLOUD_ACTION_META[${key}]`);
  }
});

test("T02-5: mp-buyer sharedPrimitives exports frozen BUYER_REFUND_TRIGGERS matching @wxtz/shared SSOT", async () => {
  const mpBuyerPrimPath = path.join(ROOT, "packages/mp-buyer/utils/sharedPrimitives.ts");
  assert.equal(fs.existsSync(mpBuyerPrimPath), true, "packages/mp-buyer/utils/sharedPrimitives.ts must exist");
  const mpBuyerPrimMod = (await import(pathToFileURL(mpBuyerPrimPath).href)) as Record<string, unknown>;
  assert.equal(Array.isArray(mpBuyerPrimMod.BUYER_REFUND_TRIGGERS), true);
  assert.equal(Object.isFrozen(mpBuyerPrimMod.BUYER_REFUND_TRIGGERS), true);
  assert.deepEqual(
    [...(mpBuyerPrimMod.BUYER_REFUND_TRIGGERS as unknown[])],
    [...sharedNamespace.BUYER_REFUND_TRIGGERS],
  );
});


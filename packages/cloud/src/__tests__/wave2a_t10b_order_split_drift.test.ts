import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const ORDER_SPLIT_SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-order-split-stock.mjs");
const LEXER_SCRIPT_PATH = path.join(ROOT, "scripts/audit/js-lexer.mjs");

type OrderSplitDriftReport = {
  ok: boolean;
  hasDrift: boolean;
  syncCommit: string;
  syncCoveredSha256: string;
  actualCoveredSha256: string;
  coveredHashMatched: boolean;
  coveredHashMismatch: string | null;
  effectiveCoveredFiles: string[];
  gitError: string | null;
};

type OrderSplitModule = Record<string, unknown> & {
  SYNC_COMMIT: string;
  SYNC_COVERED_SHA256: string;
  COVERED_FILES: readonly string[];
  collectEffectiveOrderSplitCoveredFiles: (rootDir?: string, rootFiles?: readonly string[]) => string[];
  computeCoveredFilesHash: (rootDir?: string, effectiveCoveredFiles?: readonly string[]) => string;
  evaluateOrderSplitStockDrift: (opts?: {
    rootDir?: string;
    syncCommit?: string;
    syncCoveredSha256?: string;
    coveredFiles?: readonly string[];
    skipGit?: boolean;
    skipSany?: boolean;
    toolchainRootDir?: string;
  }) => OrderSplitDriftReport;
};

type JsLexerModule = {
  lexJsTs: (src: string) => { codeNoComments: string };
};

const REQUIRED_NEWLY_COVERED_FILES = [
  "packages/cloud/src/services/fulfillment/keptStock.ts",
  "packages/shared/src/status.ts",
  "packages/shared/src/schemas.ts",
  "packages/shared/src/doudian/orderIdentity.ts",
] as const;

async function loadOrderSplitModule(): Promise<OrderSplitModule> {
  return (await import(pathToFileURL(ORDER_SPLIT_SCRIPT_PATH).href)) as OrderSplitModule;
}

async function loadLexerModule(): Promise<JsLexerModule> {
  return (await import(pathToFileURL(LEXER_SCRIPT_PATH).href)) as JsLexerModule;
}

function createTempOrderSplitRepo(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t10b-order-split-"));
  for (const relDir of [
    "packages/cloud/src",
    "packages/shared/src",
    "formal/order-split-stock",
    ".agents/skills/verify-order-split-stock-formal",
  ]) {
    fs.cpSync(path.join(ROOT, relDir), path.join(tmpRoot, relDir), {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}__tests__`) && !src.includes(`${path.sep}__repro__`),
    });
  }
  return tmpRoot;
}

test("T10b.1: check-order-split-stock.mjs does not exclude keptStock.ts and covers keptStock.ts, status.ts, schemas.ts, and orderIdentity.ts", async () => {
  const mod = await loadOrderSplitModule();
  const { lexJsTs } = await loadLexerModule();
  const scriptSrc = fs.readFileSync(ORDER_SPLIT_SCRIPT_PATH, "utf8");
  const { codeNoComments } = lexJsTs(scriptSrc);

  const exportedDenylist = mod.UNRELATED_HUB_IMPORTS;
  if (exportedDenylist instanceof Set) {
    assert.equal(
      exportedDenylist.has("packages/cloud/src/services/fulfillment/keptStock.ts"),
      false,
      "UNRELATED_HUB_IMPORTS Set must not exclude packages/cloud/src/services/fulfillment/keptStock.ts",
    );
  } else if (Array.isArray(exportedDenylist)) {
    assert.equal(
      exportedDenylist.includes("packages/cloud/src/services/fulfillment/keptStock.ts"),
      false,
      "UNRELATED_HUB_IMPORTS array must not exclude packages/cloud/src/services/fulfillment/keptStock.ts",
    );
  }

  for (const m of codeNoComments.matchAll(
    /UNRELATED_HUB_IMPORTS\s*=\s*(?:Object\.freeze\s*\(\s*)?(?:new\s+Set\s*\(\s*)?\[\s*([\s\S]*?)\]/g,
  )) {
    const body = m[1] ?? "";
    assert.equal(
      body.includes("packages/cloud/src/services/fulfillment/keptStock.ts"),
      false,
      "check-order-split-stock.mjs UNRELATED_HUB_IMPORTS must not exclude packages/cloud/src/services/fulfillment/keptStock.ts",
    );
  }

  const live = mod.evaluateOrderSplitStockDrift({ rootDir: ROOT, skipGit: true, skipSany: true });
  assert.equal(live.ok, true, `Expected clean ROOT OrderSplitStock drift check, got: ${JSON.stringify(live)}`);

  const effectiveCovered = mod.collectEffectiveOrderSplitCoveredFiles(ROOT);
  for (const reqFile of REQUIRED_NEWLY_COVERED_FILES) {
    assert.ok(
      effectiveCovered.includes(reqFile),
      `Expected collectEffectiveOrderSplitCoveredFiles() to include ${reqFile}`,
    );
  }
});

test("T10b.2: RT-08 mutating packages/shared/src/status.ts or packages/cloud/src/services/fulfillment/keptStock.ts changes covered hash and trips drift", async () => {
  const mod = await loadOrderSplitModule();
  const tmpRoot = createTempOrderSplitRepo();
  try {
    const baseHash = mod.computeCoveredFilesHash(tmpRoot);
    const baseDrift = mod.evaluateOrderSplitStockDrift({ rootDir: tmpRoot, skipGit: true, skipSany: true });
    assert.equal(baseDrift.ok, true, `Expected clean tmpRoot OrderSplitStock baseline, got: ${JSON.stringify(baseDrift)}`);
    assert.equal(baseHash, mod.SYNC_COVERED_SHA256);

    for (const targetRel of [
      "packages/shared/src/status.ts",
      "packages/cloud/src/services/fulfillment/keptStock.ts",
    ] as const) {
      const targetAbs = path.join(tmpRoot, targetRel);
      const orig = fs.readFileSync(targetAbs, "utf8");
      try {
        fs.writeFileSync(targetAbs, `${orig}\nexport const __rt08OrderSplitDriftProbe = 1;\n`, "utf8");
        const mutatedHash = mod.computeCoveredFilesHash(tmpRoot);
        assert.notEqual(
          mutatedHash,
          baseHash,
          `RT-08: mutating ${targetRel} must change computeCoveredFilesHash()`,
        );
        const mutatedDrift = mod.evaluateOrderSplitStockDrift({ rootDir: tmpRoot, skipGit: true, skipSany: true });
        assert.equal(
          mutatedDrift.ok,
          false,
          `RT-08: mutating ${targetRel} must trip evaluateOrderSplitStockDrift()`,
        );
        assert.equal(mutatedDrift.coveredHashMatched, false);
      } finally {
        fs.writeFileSync(targetAbs, orig, "utf8");
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("T10b.3: editing unrelated RPC contract files does not trigger false OrderSplitStock drift while stockLock.ts still fails closed", async () => {
  const mod = await loadOrderSplitModule();
  const tmpRoot = createTempOrderSplitRepo();
  try {
    const covered = mod.collectEffectiveOrderSplitCoveredFiles(tmpRoot);
    assert.equal(covered.some((rel) => rel.startsWith("packages/shared/src/contracts/")), false);

    const baseHash = mod.computeCoveredFilesHash(tmpRoot);
    for (const unrelatedRel of [
      "packages/shared/src/contracts/adminContracts.ts",
      "packages/shared/src/contracts/metaContracts.ts",
    ] as const) {
      const abs = path.join(tmpRoot, unrelatedRel);
      const orig = fs.readFileSync(abs, "utf8");
      try {
        fs.writeFileSync(abs, `${orig}\nexport type __UnrelatedAdminContractProbe = { ok: boolean };\n`, "utf8");
        assert.equal(mod.computeCoveredFilesHash(tmpRoot), baseHash);
        const drift = mod.evaluateOrderSplitStockDrift({ rootDir: tmpRoot, skipGit: true, skipSany: true });
        assert.equal(drift.ok, true, `Editing ${unrelatedRel} must not trigger false OrderSplitStock drift`);
      } finally {
        fs.writeFileSync(abs, orig, "utf8");
      }
    }

    const stockLockAbs = path.join(tmpRoot, "packages/cloud/src/kit/stockLock.ts");
    const stockLockOrig = fs.readFileSync(stockLockAbs, "utf8");
    try {
      fs.writeFileSync(stockLockAbs, `${stockLockOrig}\nexport const __stockLockDriftProbe = 1;\n`, "utf8");
      const drift = mod.evaluateOrderSplitStockDrift({ rootDir: tmpRoot, skipGit: true, skipSany: true });
      assert.equal(drift.ok, false, "Editing stockLock.ts must still fail closed on OrderSplitStock drift");
    } finally {
      fs.writeFileSync(stockLockAbs, stockLockOrig, "utf8");
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

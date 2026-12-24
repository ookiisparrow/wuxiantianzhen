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
  sidecarMismatches: string[];
  tier2CheckedFiles: string[];
  tier2Failures: string[];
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

const REQUIRED_TIER1_FILES = [
  "packages/shared/src/status.ts",
  "packages/shared/src/outcome.ts",
  "packages/shared/src/doudian/orderIdentity.ts",
  "packages/shared/src/doudian/packageAftersale.ts",
  "packages/cloud/src/kit/stockLock.ts",
  "packages/cloud/src/kit/orderLifecycle.ts",
  "packages/cloud/src/services/douyinCsv.ts",
  "packages/cloud/src/services/douyinCsv/logisticsSync.ts",
  "packages/cloud/src/services/buyerMall.ts",
  "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts",
  "packages/cloud/src/services/buyerMall/sweeps.ts",
  "packages/cloud/src/services/buyerPortalService.ts",
  "packages/cloud/src/services/fulfillment/keptStock.ts",
  "formal/order-split-stock/OrderSplitStock.tla",
  "formal/order-split-stock/OrderSplitStock.cfg",
] as const;

const REQUIRED_TIER2_SHELLS = [
  "packages/cloud/src/services/catalogAdmin.ts",
  "packages/cloud/src/services/dispatch.ts",
  "packages/cloud/src/services/systemOpsService.ts",
  "packages/cloud/src/runtime/routes/system.ts",
  "packages/cloud/src/runtime/routes/buyer.ts",
  "packages/cloud/src/services/buyerMall/helpers.ts",
  "packages/cloud/src/services/fulfillment.ts",
  "packages/cloud/src/services/douyinCsv/shared.ts",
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

test("T10b.1: check-order-split-stock.mjs removes UNRELATED_HUB_IMPORTS, hashes <= 20 Tier-1 files, and guards all 8 Tier-2 shells", async () => {
  const mod = await loadOrderSplitModule();
  const { lexJsTs } = await loadLexerModule();
  const scriptSrc = fs.readFileSync(ORDER_SPLIT_SCRIPT_PATH, "utf8");
  const { codeNoComments } = lexJsTs(scriptSrc);

  const exportedDenylist = mod.UNRELATED_HUB_IMPORTS;
  if (exportedDenylist instanceof Set) {
    assert.equal(exportedDenylist.size, 0, `Expected empty UNRELATED_HUB_IMPORTS Set, got ${exportedDenylist.size}`);
  } else if (Array.isArray(exportedDenylist)) {
    assert.equal(exportedDenylist.length, 0, `Expected empty UNRELATED_HUB_IMPORTS array, got ${exportedDenylist.length}`);
  }

  for (const m of codeNoComments.matchAll(
    /UNRELATED_HUB_IMPORTS\s*=\s*(?:Object\.freeze\s*\(\s*)?(?:new\s+Set\s*\(\s*)?\[\s*([\s\S]*?)\]/g,
  )) {
    assert.equal(
      (m[1] ?? "").trim(),
      "",
      `check-order-split-stock.mjs UNRELATED_HUB_IMPORTS must be removed or empty, found: ${(m[1] ?? "").trim().slice(0, 120)}`,
    );
  }

  const live = mod.evaluateOrderSplitStockDrift({ rootDir: ROOT, skipGit: true, skipSany: true });
  assert.equal(live.ok, true, `Expected clean ROOT OrderSplitStock drift check, got: ${JSON.stringify(live)}`);

  const effectiveCovered = mod.collectEffectiveOrderSplitCoveredFiles(ROOT);
  assert.ok(
    effectiveCovered.length <= 20,
    `Expected <= 20 Tier-1 effective covered files, got ${effectiveCovered.length}: ${effectiveCovered.join(", ")}`,
  );
  for (const reqFile of REQUIRED_TIER1_FILES) {
    assert.ok(
      effectiveCovered.includes(reqFile),
      `Expected collectEffectiveOrderSplitCoveredFiles() to include ${reqFile}`,
    );
  }
  for (const dropped of [
    "packages/shared/src/schemas.ts",
    "packages/shared/src/index.ts",
    "packages/cloud/src/kit/resilience.ts",
    "packages/cloud/src/kit/alertExit.ts",
    "packages/cloud/src/services/catalogAdmin.ts",
    "packages/cloud/src/services/dispatch.ts",
    "packages/cloud/src/services/systemOpsService.ts",
    "packages/cloud/src/runtime/routes/system.ts",
    "packages/cloud/src/runtime/routes/buyer.ts",
  ]) {
    assert.equal(effectiveCovered.includes(dropped), false, `Removed hub/shell ${dropped} must not be in Tier-1 hashed files`);
  }
  for (const shellRel of REQUIRED_TIER2_SHELLS) {
    assert.ok(live.tier2CheckedFiles.includes(shellRel), `Missing required Tier-2 shell guard for ${shellRel}`);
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

test("T10b.3: editing unrelated RPC contract and removed hub files does not trigger false OrderSplitStock drift while stockLock.ts still fails closed", async () => {
  const mod = await loadOrderSplitModule();
  const tmpRoot = createTempOrderSplitRepo();
  try {
    const covered = mod.collectEffectiveOrderSplitCoveredFiles(tmpRoot);
    assert.equal(covered.some((rel) => rel.startsWith("packages/shared/src/contracts/")), false);

    const baseHash = mod.computeCoveredFilesHash(tmpRoot);
    for (const unrelatedRel of [
      "packages/shared/src/contracts/adminContracts.ts",
      "packages/shared/src/contracts/metaContracts.ts",
      "packages/shared/src/schemas.ts",
      "packages/cloud/src/kit/resilience.ts",
      "packages/cloud/src/services/douyinCsv/dispatchQueue.ts",
    ] as const) {
      const abs = path.join(tmpRoot, unrelatedRel);
      const orig = fs.readFileSync(abs, "utf8");
      try {
        fs.writeFileSync(abs, `${orig}\nexport type __UnrelatedProbe = { ok: boolean };\n`, "utf8");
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

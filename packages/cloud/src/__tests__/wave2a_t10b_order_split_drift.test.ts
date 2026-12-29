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
  effectiveCoveredFiles: string[];
  sidecarMismatches: string[];
  cfgMismatches: string[];
};

type OrderSplitModule = Record<string, unknown> & {
  COVERED_FILES: readonly string[];
  collectEffectiveOrderSplitCoveredFiles: (rootDir?: string, rootFiles?: readonly string[]) => string[];
  evaluateOrderSplitStockDrift: (opts?: {
    rootDir?: string;
    coveredFiles?: readonly string[];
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

test("T10b.1: check-order-split-stock.mjs retires SYNC_COMMIT/SYNC_COVERED_SHA256/TIER2_SHELL_GUARDS and bounds covered set to <= 20 files", async () => {
  const mod = await loadOrderSplitModule();
  const { lexJsTs } = await loadLexerModule();
  const scriptSrc = fs.readFileSync(ORDER_SPLIT_SCRIPT_PATH, "utf8");
  const { codeNoComments } = lexJsTs(scriptSrc);

  assert.equal("SYNC_COMMIT" in mod, false);
  assert.equal("SYNC_COVERED_SHA256" in mod, false);
  assert.equal("TIER2_SHELL_GUARDS" in mod, false);
  assert.equal("UNRELATED_HUB_IMPORTS" in mod, false);
  assert.equal(/\b(?:SYNC_COMMIT|SYNC_COVERED_SHA256|TIER2_SHELL_GUARDS|UNRELATED_HUB_IMPORTS)\b/.test(codeNoComments), false);

  const live = mod.evaluateOrderSplitStockDrift({ rootDir: ROOT, skipSany: true });
  assert.equal(live.ok, true, `Expected clean ROOT OrderSplitStock drift check, got: ${JSON.stringify(live)}`);

  const effectiveCovered = mod.collectEffectiveOrderSplitCoveredFiles(ROOT);
  assert.ok(
    effectiveCovered.length <= 20,
    `Expected <= 20 effective covered files, got ${effectiveCovered.length}: ${effectiveCovered.join(", ")}`,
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
    assert.equal(effectiveCovered.includes(dropped), false, `Excluded hub/shell ${dropped} must not be in covered files`);
  }
});

test("T10b.2: RT-08 missing status.ts / keptStock.ts or unauthorized imports in keptStock.ts trip structural drift", async () => {
  const mod = await loadOrderSplitModule();
  const tmpRoot = createTempOrderSplitRepo();
  try {
    const baseDrift = mod.evaluateOrderSplitStockDrift({ rootDir: tmpRoot, skipSany: true });
    assert.equal(baseDrift.ok, true, `Expected clean tmpRoot OrderSplitStock baseline, got: ${JSON.stringify(baseDrift)}`);

    for (const targetRel of [
      "packages/shared/src/status.ts",
      "packages/cloud/src/services/fulfillment/keptStock.ts",
    ] as const) {
      const targetAbs = path.join(tmpRoot, targetRel);
      const orig = fs.readFileSync(targetAbs, "utf8");
      try {
        fs.writeFileSync(
          targetAbs,
          `import type { PatternValidationWarning } from "@wxtz/shared";\nexport type __Rt08Warn = PatternValidationWarning;\n${orig}`,
          "utf8",
        );
        const badBarrel = mod.evaluateOrderSplitStockDrift({ rootDir: tmpRoot, skipSany: true });
        assert.equal(badBarrel.ok, false, `RT-08: unauthorized bare @wxtz/shared symbol in ${targetRel} must fail closed`);
        assert.ok(badBarrel.sidecarMismatches.some((m) => m.includes("PatternValidationWarning")));

        fs.unlinkSync(targetAbs);
        const missingDrift = mod.evaluateOrderSplitStockDrift({ rootDir: tmpRoot, skipSany: true });
        assert.equal(missingDrift.ok, false, `RT-08: missing ${targetRel} on disk must fail closed`);
        assert.ok(missingDrift.cfgMismatches.some((m) => m.includes(`Missing covered file: ${targetRel}`)));
      } finally {
        fs.writeFileSync(targetAbs, orig, "utf8");
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("T10b.3: editing unrelated RPC contract and peripheral files does not trigger false OrderSplitStock drift while stockLock.ts boundary violations fail closed", async () => {
  const mod = await loadOrderSplitModule();
  const tmpRoot = createTempOrderSplitRepo();
  try {
    const covered = mod.collectEffectiveOrderSplitCoveredFiles(tmpRoot);
    assert.equal(covered.some((rel) => rel.startsWith("packages/shared/src/contracts/")), false);

    for (const unrelatedRel of [
      "packages/shared/src/contracts/adminContracts.ts",
      "packages/shared/src/contracts/metaContracts.ts",
      "packages/shared/src/schemas.ts",
      "packages/cloud/src/kit/resilience.ts",
      "packages/cloud/src/services/douyinCsv/dispatchQueue.ts",
      "packages/cloud/src/services/catalogAdmin.ts",
      "packages/cloud/src/services/dispatch.ts",
    ] as const) {
      const abs = path.join(tmpRoot, unrelatedRel);
      const orig = fs.readFileSync(abs, "utf8");
      try {
        fs.writeFileSync(abs, `${orig}\nexport type __UnrelatedProbe = { ok: boolean };\n`, "utf8");
        const drift = mod.evaluateOrderSplitStockDrift({ rootDir: tmpRoot, skipSany: true });
        assert.equal(drift.ok, true, `Editing ${unrelatedRel} must not trigger false OrderSplitStock drift`);
      } finally {
        fs.writeFileSync(abs, orig, "utf8");
      }
    }

    const stockLockAbs = path.join(tmpRoot, "packages/cloud/src/kit/stockLock.ts");
    const stockLockOrig = fs.readFileSync(stockLockAbs, "utf8");
    try {
      fs.writeFileSync(stockLockAbs, `import ".";\n${stockLockOrig}`, "utf8");
      const drift = mod.evaluateOrderSplitStockDrift({ rootDir: tmpRoot, skipSany: true });
      assert.equal(drift.ok, false, "Bare '.' relative import in stockLock.ts must fail closed");
    } finally {
      fs.writeFileSync(stockLockAbs, stockLockOrig, "utf8");
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

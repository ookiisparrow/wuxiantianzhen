import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-order-split-stock.mjs");

type OrderSplitStockValidation = {
  ok: boolean;
  errors: string[];
  specPath: string;
  mainCfgPath: string;
  mutantsDir: string;
  mainInvariants: string[];
  mutantFiles: string[];
};

type TlcRunSummary = {
  passed: boolean;
  violatedInvs: string[];
  deadlock: boolean;
  syntaxOrSemanticErr: boolean;
  modelCompletedOk: boolean;
  states: { generated: number; distinct: number } | null;
  elapsed: string | null;
  output: string;
};

type MutantRunSummary = TlcRunSummary & {
  name: string;
  expected: string[];
};

type OrderSplitStockDrift = {
  ok: boolean;
  hasDrift: boolean;
  effectiveCoveredFiles: string[];
  sidecarMismatches: string[];
  constantMismatches: string[];
  cfgMismatches: string[];
  cfgValidation: OrderSplitStockValidation;
  skillMismatches: string[];
  sany: { ok: boolean; skipped: boolean; errors: string[]; output: string };
};

type OrderSplitStockModule = {
  REQUIRED_MAIN_INVARIANTS: readonly string[];
  MUTANT_EXPECTATIONS: Readonly<Record<string, readonly string[]>>;
  COVERED_FILES: readonly string[];
  checkSkillSyncParity: (
    rootDir?: string,
    opts?: { coveredFiles?: readonly string[] },
  ) => string[];
  findToolchain: (rootDir?: string) => {
    available: boolean;
    javaBin: string | null;
    javaSource: string | null;
    tlaJar: string | null;
    jarSha256: string | null;
    jarValid: boolean;
  };
  validateOrderSplitStockConfigs: (rootDir?: string) => OrderSplitStockValidation;
  runSanySyntaxCheck: (rootDir?: string, opts?: { specPath?: string; toolchainRootDir?: string }) => {
    ok: boolean;
    skipped: boolean;
    errors: string[];
    output: string;
  };
  evaluateOrderSplitStockDrift: (opts?: {
    rootDir?: string;
    coveredFiles?: readonly string[];
    skipSany?: boolean;
    toolchainRootDir?: string;
  }) => OrderSplitStockDrift;
  runOrderSplitStockCheck: (opts?: {
    rootDir?: string;
    cfgOnly?: boolean;
    driftOnly?: boolean;
    allowDrift?: boolean;
    mainOnly?: boolean;
    onlyMutant?: string | null;
    showTrace?: boolean;
    silent?: boolean;
  }) => {
    ok: boolean;
    cfgOnly: boolean;
    driftOnly: boolean;
    drift: OrderSplitStockDrift | null;
    validation: OrderSplitStockValidation;
    mainPassed: boolean;
    main: TlcRunSummary | null;
    mutants: MutantRunSummary[];
    errors: string[];
  };
};

async function loadModule(): Promise<OrderSplitStockModule> {
  return (await import(pathToFileURL(SCRIPT_PATH).href)) as OrderSplitStockModule;
}

function copyModelToTempRoot(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-order-split-stock-test-"));
  for (const rel of [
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
  ]) {
    const dst = path.join(tmpRoot, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), dst);
  }
  const srcDir = path.join(ROOT, "formal/order-split-stock");
  const dstDir = path.join(tmpRoot, "formal/order-split-stock");
  fs.cpSync(srcDir, dstDir, { recursive: true });
  return tmpRoot;
}

test("OrderSplitStock formal configs: live spec, main cfg (5 invariants), and 4 mutant cfgs validate cleanly", async () => {
  const mod = await loadModule();
  const validation = mod.validateOrderSplitStockConfigs(ROOT);
  assert.equal(validation.ok, true, `Unexpected validation errors: ${validation.errors.join("; ")}`);
  assert.deepEqual(
    [...validation.mainInvariants].sort(),
    [...mod.REQUIRED_MAIN_INVARIANTS].sort(),
  );
  assert.deepEqual(validation.mutantFiles, [
    "no_circuit_open_stock_rollback.cfg",
    "no_partial_refund_split_freeze.cfg",
    "no_sibling_poison_isolation.cfg",
    "no_sku_qty_conservation.cfg",
  ]);

  const cliCfg = spawnSync(process.execPath, [SCRIPT_PATH, "--cfg-only"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(cliCfg.status, 0, `CLI --cfg-only failed: ${cliCfg.stdout}\n${cliCfg.stderr}`);
});

test("OrderSplitStock formal configs: fail closed on missing invariant, commented-out invariant, or missing mutant", async () => {
  const mod = await loadModule();

  // 1) Missing required invariant in OrderSplitStock.cfg
  const tmpMissingInv = copyModelToTempRoot();
  try {
    const cfgPath = path.join(tmpMissingInv, "formal/order-split-stock/OrderSplitStock.cfg");
    const raw = fs.readFileSync(cfgPath, "utf8").replace("INVARIANT StockReservationConservation", "");
    fs.writeFileSync(cfgPath, raw, "utf8");
    const res = mod.validateOrderSplitStockConfigs(tmpMissingInv);
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes("StockReservationConservation")),
      `Expected StockReservationConservation error, got: ${res.errors.join("; ")}`,
    );
  } finally {
    fs.rmSync(tmpMissingInv, { recursive: true, force: true });
  }

  // 2) Commented-out required invariant in OrderSplitStock.cfg
  const tmpCommentedInv = copyModelToTempRoot();
  try {
    const cfgPath = path.join(tmpCommentedInv, "formal/order-split-stock/OrderSplitStock.cfg");
    const raw = fs.readFileSync(cfgPath, "utf8").replace(
      "INVARIANT NoPoisonedSiblingDispatched",
      "\\* INVARIANT NoPoisonedSiblingDispatched",
    );
    fs.writeFileSync(cfgPath, raw, "utf8");
    const res = mod.validateOrderSplitStockConfigs(tmpCommentedInv);
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes("NoPoisonedSiblingDispatched")),
      `Expected NoPoisonedSiblingDispatched error, got: ${res.errors.join("; ")}`,
    );
  } finally {
    fs.rmSync(tmpCommentedInv, { recursive: true, force: true });
  }

  // 3) Missing mutant config
  const tmpMissingMutant = copyModelToTempRoot();
  try {
    fs.unlinkSync(path.join(tmpMissingMutant, "formal/order-split-stock/mutants/no_partial_refund_split_freeze.cfg"));
    const res = mod.validateOrderSplitStockConfigs(tmpMissingMutant);
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes("no_partial_refund_split_freeze")),
      `Expected missing mutant error, got: ${res.errors.join("; ")}`,
    );
  } finally {
    fs.rmSync(tmpMissingMutant, { recursive: true, force: true });
  }
});

function copyOrderSplitRepoToTempRoot(coveredFiles: readonly string[]): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-order-split-drift-test-"));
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
  for (const rel of coveredFiles) {
    assert.ok(fs.existsSync(path.join(tmpRoot, rel)), `Expected copied file ${rel}`);
  }
  return tmpRoot;
}

test("OrderSplitStock SKILL.md parity rejects retired SYNC_COMMIT/SYNC_COVERED_SHA256 metadata and missing COVERED_FILES", async () => {
  const mod = await loadModule();
  const liveParity = mod.checkSkillSyncParity(ROOT);
  assert.deepEqual(liveParity, []);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-order-split-skill-"));
  try {
    const skillDir = path.join(tmpRoot, ".agents/skills/verify-order-split-stock-formal");
    fs.mkdirSync(skillDir, { recursive: true });
    const skillPath = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(
      skillPath,
      `- **SYNC_COMMIT**：\`deadbeef\`\n- **SYNC_COVERED_SHA256**：\`${"0".repeat(64)}\`\n`,
      "utf8",
    );
    const errs = mod.checkSkillSyncParity(tmpRoot);
    assert.ok(errs.some((e) => e.includes("retired SYNC_COMMIT / SYNC_COVERED_SHA256")), JSON.stringify(errs));
    assert.ok(errs.some((e) => e.includes("COVERED_FILES entry missing")), JSON.stringify(errs));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("OrderSplitStock structural drift & SANY: clean passes, missing covered file fails, unlisted sidecar/cross-workspace/bare-dir fails, benign edit passes, TLA corruption fails", async () => {
  const mod = await loadModule();
  const rootDrift = mod.evaluateOrderSplitStockDrift({ rootDir: ROOT });
  assert.equal(
    rootDrift.ok,
    true,
    `Expected clean drift check on ROOT, errors: ${[
      ...rootDrift.sidecarMismatches,
      ...rootDrift.constantMismatches,
      ...rootDrift.cfgMismatches,
      ...rootDrift.cfgValidation.errors,
      ...rootDrift.sany.errors,
    ].join("; ")}`,
  );

  const cleanTmp = copyOrderSplitRepoToTempRoot(rootDrift.effectiveCoveredFiles);
  try {
    const cleanRes = mod.evaluateOrderSplitStockDrift({ rootDir: cleanTmp, toolchainRootDir: ROOT });
    assert.equal(cleanRes.ok, true);
    assert.deepEqual(cleanRes.sidecarMismatches, []);
    assert.equal(cleanRes.sany.ok, true);

    const mergeBudgetPath = path.join(cleanTmp, "packages/cloud/src/services/douyinCsv/mergeBudget.ts");
    const origMergeBudget = fs.readFileSync(mergeBudgetPath, "utf8");
    try {
      fs.writeFileSync(mergeBudgetPath, `${origMergeBudget}\n// benign support edit\n`, "utf8");
      const benignRes = mod.evaluateOrderSplitStockDrift({ rootDir: cleanTmp, skipSany: true });
      assert.equal(benignRes.ok, true, "Benign edit to allowlisted mergeBudget.ts must not cause false drift");
    } finally {
      fs.writeFileSync(mergeBudgetPath, origMergeBudget, "utf8");
    }

    const stockPath = path.join(cleanTmp, "packages/cloud/src/kit/stockLock.ts");
    const origStock = fs.readFileSync(stockPath, "utf8");
    try {
      fs.unlinkSync(stockPath);
      const missingRes = mod.evaluateOrderSplitStockDrift({ rootDir: cleanTmp, skipSany: true });
      assert.equal(missingRes.ok, false);
      assert.ok(missingRes.cfgValidation.errors.some((e) => e.includes("Missing covered file: packages/cloud/src/kit/stockLock.ts")));
    } finally {
      fs.writeFileSync(stockPath, origStock, "utf8");
    }

    const rogueSidecarPath = path.join(cleanTmp, "packages/cloud/src/kit/rogueUnlistedSidecar.ts");
    try {
      fs.writeFileSync(rogueSidecarPath, "export const rogueVal = 1;\n", "utf8");
      fs.writeFileSync(
        stockPath,
        `import { rogueVal } from "./rogueUnlistedSidecar.ts";\nvoid rogueVal;\n${origStock}`,
        "utf8",
      );
      const sidecarRes = mod.evaluateOrderSplitStockDrift({ rootDir: cleanTmp, skipSany: true });
      assert.equal(sidecarRes.ok, false, "Unlisted relative sidecar in Tier-1 must fail closed");
      assert.ok(sidecarRes.sidecarMismatches.some((m) => m.includes("rogueUnlistedSidecar.ts")));
    } finally {
      fs.writeFileSync(stockPath, origStock, "utf8");
      fs.rmSync(rogueSidecarPath, { force: true });
    }

    try {
      fs.writeFileSync(stockPath, `import "..";\nimport "@wxtz/workstation";\n${origStock}`, "utf8");
      const forbiddenSpecRes = mod.evaluateOrderSplitStockDrift({ rootDir: cleanTmp, skipSany: true });
      assert.equal(forbiddenSpecRes.ok, false);
      assert.ok(forbiddenSpecRes.sidecarMismatches.some((m) => m.includes('bare directory relative import ".."')));
      assert.ok(forbiddenSpecRes.sidecarMismatches.some((m) => m.includes('cross-workspace package "@wxtz/workstation"')));
    } finally {
      fs.writeFileSync(stockPath, origStock, "utf8");
    }

    try {
      fs.writeFileSync(stockPath, `${origStock}\nexport const __dyn = (p: string) => import(p);\n`, "utf8");
      const dynRes = mod.evaluateOrderSplitStockDrift({ rootDir: cleanTmp, skipSany: true });
      assert.equal(dynRes.ok, false);
      assert.ok(dynRes.sidecarMismatches.some((m) => m.includes("unresolvable dynamic import")));
    } finally {
      fs.writeFileSync(stockPath, origStock, "utf8");
    }

    const cfgPath = path.join(cleanTmp, "formal/order-split-stock/OrderSplitStock.cfg");
    const origCfg = fs.readFileSync(cfgPath, "utf8");
    try {
      fs.writeFileSync(cfgPath, `${origCfg}\nCHECK_DEADLOCK FALSE\n`, "utf8");
      const cfgDrift = mod.evaluateOrderSplitStockDrift({ rootDir: cleanTmp, skipSany: true });
      assert.equal(cfgDrift.ok, false);
      assert.ok(cfgDrift.cfgMismatches.some((e) => e.includes("CHECK_DEADLOCK FALSE")));
    } finally {
      fs.writeFileSync(cfgPath, origCfg, "utf8");
    }

    const tlaPath = path.join(cleanTmp, "formal/order-split-stock/OrderSplitStock.tla");
    const origTla = fs.readFileSync(tlaPath, "utf8");
    try {
      fs.writeFileSync(tlaPath, `${origTla}\n@@@\n`, "utf8");
      const trailingRes = mod.evaluateOrderSplitStockDrift({ rootDir: cleanTmp, toolchainRootDir: ROOT });
      assert.equal(trailingRes.ok, false);
      assert.equal(trailingRes.sany.ok, false);

      fs.writeFileSync(tlaPath, origTla.replace("====", "@@@\n===="), "utf8");
      const innerRes = mod.evaluateOrderSplitStockDrift({ rootDir: cleanTmp, toolchainRootDir: ROOT });
      assert.equal(innerRes.ok, false);
      assert.equal(innerRes.sany.ok, false);
    } finally {
      fs.writeFileSync(tlaPath, origTla, "utf8");
    }
  } finally {
    fs.rmSync(cleanTmp, { recursive: true, force: true });
  }
});

test("OrderSplitStock TLC end-to-end: main model passes with 0 deadlocks and all 4 mutants fail on exact invariants", async () => {
  const mod = await loadModule();
  const tc = mod.findToolchain(ROOT);
  assert.equal(
    tc.available,
    true,
    "Formal TLA+ toolchain (.tools/formal/tla2tools.jar + Java >= 11) must be available (fail-closed; run `npm run formal:dispatch-reship -- --bootstrap-only`)",
  );

  const startedAt = Date.now();
  const res = mod.runOrderSplitStockCheck({ rootDir: ROOT, silent: true });
  const durationMs = Date.now() - startedAt;

  assert.equal(res.ok, true, `TLC check failed (${durationMs}ms): ${res.errors.join("; ")}`);
  assert.equal(res.mainPassed, true);
  assert.ok(res.main, "Expected main TLC summary");
  assert.equal(res.main.deadlock, false, "Main model hit unexpected deadlock");
  assert.deepEqual(res.main.violatedInvs, []);
  assert.ok((res.main.states?.distinct ?? 0) > 0, "Expected non-zero distinct states explored");

  const byName = new Map(res.mutants.map((m) => [m.name, m]));
  assert.equal(res.mutants.length, 4, `Expected 4 mutants, got ${res.mutants.length}`);

  for (const [mutantName, expectedInvs] of Object.entries(mod.MUTANT_EXPECTATIONS)) {
    const m = byName.get(mutantName);
    assert.ok(m, `Missing mutant result for ${mutantName}`);
    assert.equal(m.passed, true, `Mutant ${mutantName} did not fail on expected invariant (${expectedInvs.join("|")})`);
    assert.equal(m.deadlock, false, `Mutant ${mutantName} deadlocked instead of violating invariant`);
    assert.ok(
      m.violatedInvs.some((inv) => expectedInvs.includes(inv)),
      `Mutant ${mutantName} violated [${m.violatedInvs.join(", ")}], expected one of [${expectedInvs.join(", ")}]`,
    );
  }
});

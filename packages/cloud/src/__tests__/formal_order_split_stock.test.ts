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

type OrderSplitStockModule = {
  REQUIRED_MAIN_INVARIANTS: readonly string[];
  MUTANT_EXPECTATIONS: Readonly<Record<string, readonly string[]>>;
  findToolchain: (rootDir?: string) => {
    available: boolean;
    javaBin: string | null;
    javaSource: string | null;
    tlaJar: string | null;
    jarSha256: string | null;
    jarValid: boolean;
  };
  validateOrderSplitStockConfigs: (rootDir?: string) => OrderSplitStockValidation;
  runOrderSplitStockCheck: (opts?: {
    rootDir?: string;
    cfgOnly?: boolean;
    mainOnly?: boolean;
    onlyMutant?: string | null;
    showTrace?: boolean;
    silent?: boolean;
  }) => {
    ok: boolean;
    cfgOnly: boolean;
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
  const srcDir = path.join(ROOT, "formal/order-split-stock");
  const dstDir = path.join(tmpRoot, "formal/order-split-stock");
  fs.cpSync(srcDir, dstDir, { recursive: true });
  return tmpRoot;
}

test("OrderSplitStock formal configs: live spec, main cfg (5 invariants), and 3 mutant cfgs validate cleanly", async () => {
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

test("OrderSplitStock TLC end-to-end: main model passes with 0 deadlocks and all 3 historical-bug mutants fail on exact invariants", async () => {
  const mod = await loadModule();
  const tc = mod.findToolchain(ROOT);
  if (!tc.available) {
    // CI or minimal environment without bootstrapped .tools/formal toolchain: cfg-only already verified above
    const cfgRes = mod.runOrderSplitStockCheck({ rootDir: ROOT, cfgOnly: true, silent: true });
    assert.equal(cfgRes.ok, true);
    return;
  }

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
  assert.equal(res.mutants.length, 3, `Expected 3 mutants, got ${res.mutants.length}`);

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

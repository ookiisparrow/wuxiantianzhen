import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const FORMAL_COMMON_PATH = path.join(ROOT, "scripts/formal/formal-runner-common.mjs");
const DISPATCH_SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-dispatch-reship.mjs");
const ORDER_SPLIT_SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-order-split-stock.mjs");
const CRON_LEASE_SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-cron-lease-watchdog.mjs");
const WEBHOOK_OUT_OF_ORDER_SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-webhook-out-of-order.mjs");
const PAYOUT_SETTLEMENT_SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-payout-settlement.mjs");
const BLIND_QC_SLA_SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-blind-qc-sla.mjs");
const BYPASS_RANGE_SCRIPT = path.join(ROOT, "scripts/audit/bypass-range.mjs");
const AUDIT_DIR = path.join(ROOT, "scripts/audit");
const LEXER_SCRIPT_PATH = path.join(ROOT, "scripts/audit/js-lexer.mjs");

type StructuralDriftReport = {
  ok: boolean;
  hasDrift: boolean;
  effectiveCoveredFiles: string[];
  sidecarMismatches: string[];
  constantMismatches: string[];
  cfgMismatches: string[];
  skillMismatches: string[];
};

type DispatchReshipModule = {
  evaluateFormalDrift: (opts?: {
    rootDir?: string;
    skipSany?: boolean;
  }) => StructuralDriftReport;
};

type OrderSplitModule = Record<string, unknown> & {
  collectEffectiveOrderSplitCoveredFiles: (rootDir?: string) => string[];
  evaluateOrderSplitStockDrift: (opts?: {
    rootDir?: string;
    skipSany?: boolean;
  }) => StructuralDriftReport;
};

type CronLeaseModule = {
  collectEffectiveCronLeaseCoveredFiles: (rootDir?: string) => string[];
  evaluateCronLeaseWatchdogDrift: (opts?: {
    rootDir?: string;
    skipSany?: boolean;
  }) => StructuralDriftReport;
};

type WebhookOutOfOrderModule = {
  collectEffectiveWebhookOutOfOrderCoveredFiles: (rootDir?: string) => string[];
  evaluateWebhookOutOfOrderDrift: (opts?: {
    rootDir?: string;
    skipSany?: boolean;
  }) => StructuralDriftReport;
};

type PayoutSettlementModule = {
  collectEffectivePayoutSettlementCoveredFiles: (rootDir?: string) => string[];
  evaluatePayoutSettlementDrift: (opts?: {
    rootDir?: string;
    skipSany?: boolean;
  }) => StructuralDriftReport;
};

type BlindQcSlaModule = {
  RUNNER_CONFIG: Record<string, unknown>;
  TRANSITIVE_COVERED_PREFIXES: readonly string[];
  UNRELATED_HUB_IMPORTS: Set<string>;
  collectEffectiveBlindQcSlaCoveredFiles: (rootDir?: string) => string[];
  evaluateBlindQcSlaDrift: (opts?: {
    rootDir?: string;
    skipSany?: boolean;
  }) => StructuralDriftReport;
  runBlindQcSlaCheck: (opts?: {
    rootDir?: string;
    cfgOnly?: boolean;
    driftOnly?: boolean;
    mainOnly?: boolean;
    onlyMutant?: string | null;
    silent?: boolean;
  }) => { ok: boolean; errors: string[] };
};

type FormalCommonModule = {
  checkTlaClosingDelimiter: (filePath: string, displayName: string) => string[];
  readInvariantsFromCfg: (cfgPath: string) => string[];
  runSanySyntaxCheck: (
    rootDir: string,
    config: Record<string, unknown>,
    opts?: { specPath?: string; toolchainRootDir?: string },
  ) => { ok: boolean; errors: string[]; output: string };
  parseTlcOutput: (output: string) => {
    violatedInvs: string[];
    deadlock: boolean;
    syntaxOrSemanticErr: boolean;
    modelCompletedOk: boolean;
    states: { generated: number; distinct: number } | null;
    elapsed: string | null;
  };
  evaluateMutantTlcRun: (
    run: {
      status: number | null;
      output: string;
      parsed: ReturnType<FormalCommonModule["parseTlcOutput"]>;
    },
    expected: readonly string[],
  ) => { caught: boolean; reason: string | null };
  bootstrapFormalToolchain: (rootDir: string) => Promise<{
    javaBin: string;
    javaSource: string;
    tlaJar: string;
    jarSha256: string;
  }>;
};

type JsLexerModule = {
  lexJsTs: (src: string) => { codeNoComments: string };
};

type OxlintProbe = {
  caseId: string;
  subId: string;
  relPath: string;
  content: string;
  expectedCode?: string;
};

type TscProbe = {
  caseId: string;
  subId: string;
  relPath: string;
  content?: string;
  search?: string;
  replace?: string;
  matchToken?: string;
};

type ProbeBundle = {
  oxlint?: readonly OxlintProbe[];
  rootTscWrites?: readonly TscProbe[];
  rootTscReplaces?: readonly TscProbe[];
  b14Replaces?: readonly TscProbe[];
};

function createTempDispatchRepoCopy(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t17d-dispatch-formal-"));
  for (const relDir of [
    "packages/shared/src",
    "packages/workstation/src",
    "packages/cloud/src",
    "formal/dispatch-reship",
    ".agents/skills/verify-dispatch-reship-formal",
  ]) {
    fs.cpSync(path.join(ROOT, relDir), path.join(tmpRoot, relDir), {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}__tests__`) && !src.includes(`${path.sep}__repro__`),
    });
  }
  return tmpRoot;
}

function createTempOrderSplitRepoCopy(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t17d-ordersplit-formal-"));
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

test("T17d.1 (R2-02): DispatchReship and OrderSplitStock enforce AST sidecar/barrel/cross-workspace boundaries without false drift on peripheral shells", async () => {
  const dispatchMod = (await import(pathToFileURL(DISPATCH_SCRIPT_PATH).href)) as DispatchReshipModule;
  const orderSplitMod = (await import(pathToFileURL(ORDER_SPLIT_SCRIPT_PATH).href)) as OrderSplitModule;
  const { lexJsTs } = (await import(pathToFileURL(LEXER_SCRIPT_PATH).href)) as JsLexerModule;

  const tmpDispatchRoot = createTempDispatchRepoCopy();
  try {
    const baseDispatch = dispatchMod.evaluateFormalDrift({ rootDir: tmpDispatchRoot, skipSany: true });
    assert.equal(baseDispatch.ok, true, `Expected clean baseline DispatchReship drift, got ${JSON.stringify(baseDispatch)}`);

    const bookingAbs = path.join(tmpDispatchRoot, "packages/workstation/src/ego/bookingOutcome.ts");
    const origBooking = fs.readFileSync(bookingAbs, "utf8");
    try {
      fs.writeFileSync(bookingAbs, `import ".";\nimport "@wxtz/admin";\n${origBooking}`, "utf8");
      const report = dispatchMod.evaluateFormalDrift({ rootDir: tmpDispatchRoot, skipSany: true });
      assert.equal(report.ok, false);
      assert.ok(report.sidecarMismatches.some((m) => m.includes('bare directory relative import "."')));
      assert.ok(report.sidecarMismatches.some((m) => m.includes('cross-workspace package "@wxtz/admin"')));
    } finally {
      fs.writeFileSync(bookingAbs, origBooking, "utf8");
    }
  } finally {
    fs.rmSync(tmpDispatchRoot, { recursive: true, force: true });
  }

  const orderSplitCode = lexJsTs(fs.readFileSync(ORDER_SPLIT_SCRIPT_PATH, "utf8")).codeNoComments;
  assert.equal("UNRELATED_HUB_IMPORTS" in orderSplitMod, false);
  assert.equal(/\bUNRELATED_HUB_IMPORTS\b/.test(orderSplitCode), false);

  const peripheralOrderSplitShells = [
    "packages/cloud/src/services/dispatch.ts",
    "packages/cloud/src/runtime/routes/system.ts",
    "packages/cloud/src/services/systemOpsService.ts",
    "packages/cloud/src/runtime/routes/buyer.ts",
    "packages/cloud/src/services/buyerMall/helpers.ts",
    "packages/cloud/src/services/fulfillment.ts",
    "packages/cloud/src/services/douyinCsv/shared.ts",
  ] as const;
  const effectiveCovered = orderSplitMod.collectEffectiveOrderSplitCoveredFiles(ROOT);
  for (const shellRel of peripheralOrderSplitShells) {
    assert.equal(effectiveCovered.includes(shellRel), false);
  }

  const tmpOrderSplitRoot = createTempOrderSplitRepoCopy();
  try {
    const baseDrift = orderSplitMod.evaluateOrderSplitStockDrift({
      rootDir: tmpOrderSplitRoot,
      skipSany: true,
    });
    assert.equal(baseDrift.ok, true, `Expected clean baseline OrderSplitStock drift, got ${JSON.stringify(baseDrift)}`);

    for (const shellRel of peripheralOrderSplitShells) {
      const absTarget = path.join(tmpOrderSplitRoot, shellRel);
      const orig = fs.readFileSync(absTarget, "utf8");
      try {
        fs.writeFileSync(absTarget, `${orig}\nexport const __r202BenignProbe = 1;\n`, "utf8");
        const benignDrift = orderSplitMod.evaluateOrderSplitStockDrift({
          rootDir: tmpOrderSplitRoot,
          skipSany: true,
        });
        assert.equal(benignDrift.ok, true, `Benign edit in ${shellRel} must not trigger false drift`);
      } finally {
        fs.writeFileSync(absTarget, orig, "utf8");
      }
    }

    const unlistedSidecarAbs = path.join(tmpOrderSplitRoot, "packages/cloud/src/services/douyinCsv/unlistedNewDep.ts");
    const douyinCsvAbs = path.join(tmpOrderSplitRoot, "packages/cloud/src/services/douyinCsv.ts");
    const origDouyinCsv = fs.readFileSync(douyinCsvAbs, "utf8");
    try {
      fs.writeFileSync(unlistedSidecarAbs, "export const unlisted = 1;\n", "utf8");
      fs.writeFileSync(
        douyinCsvAbs,
        `import { unlisted } from "./douyinCsv/unlistedNewDep.ts";\nvoid unlisted;\n${origDouyinCsv}`,
        "utf8",
      );
      const sidecarDrift = orderSplitMod.evaluateOrderSplitStockDrift({
        rootDir: tmpOrderSplitRoot,
        skipSany: true,
      });
      assert.equal(sidecarDrift.ok, false, "Adding unlisted local dependency to Tier-1 douyinCsv.ts must fail closed");
      assert.ok(sidecarDrift.sidecarMismatches.some((m) => m.includes("unlistedNewDep.ts")));
    } finally {
      fs.writeFileSync(douyinCsvAbs, origDouyinCsv, "utf8");
      fs.rmSync(unlistedSidecarAbs, { force: true });
    }
  } finally {
    fs.rmSync(tmpOrderSplitRoot, { recursive: true, force: true });
  }
});

test("T17d.2 (R2B-05): B32 probes uncoupled new DOMParser() without .parseFromString, B30 splits adminRead/auditedAdmin/auditedCall with distinct matchTokens, and runBatchedTscGroup never short-circuits || line.includes(p.relPath) past p.matchToken", async () => {
  const { lexJsTs } = (await import(pathToFileURL(LEXER_SCRIPT_PATH).href)) as JsLexerModule;
  const bypassFiles = fs
    .readdirSync(AUDIT_DIR)
    .filter((name) => /^bypass-range(?:-[A-Za-z0-9_]+)?\.mjs$/.test(name))
    .sort();

  const oxlintProbes: OxlintProbe[] = [];
  const rootTscProbes: TscProbe[] = [];
  for (const name of bypassFiles) {
    const mod = (await import(pathToFileURL(path.join(AUDIT_DIR, name)).href)) as Record<string, unknown>;
    for (const [exportName, exportVal] of Object.entries(mod)) {
      if (!/^build[A-Za-z0-9_]*Probes$/.test(exportName) || typeof exportVal !== "function") continue;
      const bundle = (exportVal as () => ProbeBundle)();
      oxlintProbes.push(...(bundle.oxlint ?? []));
      rootTscProbes.push(
        ...(bundle.rootTscWrites ?? []),
        ...(bundle.rootTscReplaces ?? []),
        ...(bundle.b14Replaces ?? []),
      );
    }
  }

  const uncoupledDomParserProbe = oxlintProbes.find(
    (p) =>
      p.caseId === "B32" &&
      /\bnew\s+DOMParser\s*\(/.test(p.content) &&
      !/\.parseFromString\b/.test(p.content),
  );
  assert.ok(
    uncoupledDomParserProbe,
    "B32 must define an uncoupled new DOMParser() probe without .parseFromString",
  );

  const b30TscProbes = rootTscProbes.filter((p) => p.caseId === "B30");
  const hofNames = ["adminRead", "auditedAdmin", "auditedCall"] as const;
  const matchedSubIds = new Set<string>();
  const matchedTokens = new Set<string>();

  for (const hof of hofNames) {
    const hit = b30TscProbes.find((p) => {
      const body = `${p.content ?? ""}\n${p.replace ?? ""}`;
      const hasThisHof = new RegExp(`\\b${hof}\\s*\\(`).test(body);
      const hasOtherHof = hofNames.some((other) => other !== hof && new RegExp(`\\b${other}\\s*\\(`).test(body));
      return hasThisHof && !hasOtherHof;
    });
    assert.ok(
      hit,
      `B30 must define an unbundled tsc probe exclusively testing ${hof}(...) without bundling the other two HOFs`,
    );
    assert.ok(
      typeof hit.matchToken === "string" && hit.matchToken.trim().length > 0,
      `B30 ${hof} probe (${hit.subId}) must declare a non-empty matchToken`,
    );
    matchedSubIds.add(hit.subId);
    matchedTokens.add(hit.matchToken.trim());
  }
  assert.equal(matchedSubIds.size, 3, "B30 adminRead, auditedAdmin, and auditedCall probes must have 3 distinct subIds");
  assert.equal(
    matchedTokens.size,
    3,
    "B30 adminRead, auditedAdmin, and auditedCall probes must declare 3 distinct matchTokens",
  );

  const bypassMainCode = lexJsTs(fs.readFileSync(BYPASS_RANGE_SCRIPT, "utf8")).codeNoComments;
  const tscGroupStart = bypassMainCode.indexOf("async function runBatchedTscGroup");
  const tscGroupEnd = bypassMainCode.indexOf("async function runPhaseP2");
  assert.ok(tscGroupStart >= 0 && tscGroupEnd > tscGroupStart, "Expected runBatchedTscGroup in bypass-range.mjs");
  const tscGroupBody = bypassMainCode.slice(tscGroupStart, tscGroupEnd);

  assert.ok(tscGroupBody.includes("matchToken"), "runBatchedTscGroup must inspect p.matchToken");
  assert.equal(
    /\|\|\s*\(\s*p\.relPath\s*&&\s*line\.includes\s*\(\s*p\.relPath\s*\)\s*\)/.test(tscGroupBody) ||
      /\|\|\s*line\.includes\s*\(\s*p\.relPath\s*\)/.test(tscGroupBody),
    false,
    "runBatchedTscGroup must not short-circuit || line.includes(p.relPath) past an explicit p.matchToken",
  );
});

test("Unified formal engine covers all 6 runners, rejects SANY/deadlock/wrong-invariant mutant exits, reuses offline toolchain, and runs through symlinks", async () => {
  const commonMod = (await import(pathToFileURL(FORMAL_COMMON_PATH).href)) as FormalCommonModule;
  const dispatchMod = (await import(pathToFileURL(DISPATCH_SCRIPT_PATH).href)) as DispatchReshipModule;
  const orderSplitMod = (await import(pathToFileURL(ORDER_SPLIT_SCRIPT_PATH).href)) as OrderSplitModule;
  const cronLeaseMod = (await import(pathToFileURL(CRON_LEASE_SCRIPT_PATH).href)) as CronLeaseModule;
  const webhookMod = (await import(pathToFileURL(WEBHOOK_OUT_OF_ORDER_SCRIPT_PATH).href)) as WebhookOutOfOrderModule;
  const payoutMod = (await import(pathToFileURL(PAYOUT_SETTLEMENT_SCRIPT_PATH).href)) as PayoutSettlementModule;
  const blindQcMod = (await import(pathToFileURL(BLIND_QC_SLA_SCRIPT_PATH).href)) as BlindQcSlaModule;

  assert.equal(dispatchMod.evaluateFormalDrift({ rootDir: ROOT, skipSany: true }).ok, true);
  assert.equal(orderSplitMod.evaluateOrderSplitStockDrift({ rootDir: ROOT, skipSany: true }).ok, true);
  assert.equal(cronLeaseMod.evaluateCronLeaseWatchdogDrift({ rootDir: ROOT, skipSany: true }).ok, true);
  assert.equal(webhookMod.evaluateWebhookOutOfOrderDrift({ rootDir: ROOT, skipSany: true }).ok, true);
  assert.equal(payoutMod.evaluatePayoutSettlementDrift({ rootDir: ROOT, skipSany: true }).ok, true);
  assert.equal(blindQcMod.evaluateBlindQcSlaDrift({ rootDir: ROOT, skipSany: true }).ok, true);

  const cronEffective = cronLeaseMod.collectEffectiveCronLeaseCoveredFiles(ROOT);
  assert.equal(cronEffective.length, 9);
  assert.equal(cronEffective.includes("packages/cloud/src/services/dispatch.ts"), false);
  assert.equal(cronEffective.includes("packages/cloud/src/services/buyerMall.ts"), false);

  const webhookEffective = webhookMod.collectEffectiveWebhookOutOfOrderCoveredFiles(ROOT);
  assert.equal(webhookEffective.length, 13);
  assert.equal(webhookEffective.includes("packages/cloud/src/kit/db.ts"), false);
  assert.equal(webhookEffective.includes("packages/cloud/src/kit/ledger.ts"), false);
  assert.equal(webhookEffective.includes("packages/shared/src/crochetValidator.ts"), false);

  const payoutEffective = payoutMod.collectEffectivePayoutSettlementCoveredFiles(ROOT);
  assert.equal(payoutEffective.length, 10);
  assert.equal(payoutEffective.includes("packages/cloud/src/kit/db.ts"), false);
  assert.equal(payoutEffective.includes("packages/cloud/src/kit/config.ts"), false);
  assert.equal(payoutEffective.includes("packages/cloud/src/kit/transition.ts"), false);
  assert.equal(payoutEffective.includes("packages/cloud/src/kit/worldInvariants.ts"), false);
  assert.equal(payoutEffective.includes("packages/shared/src/schemas.ts"), false);
  assert.equal(payoutEffective.includes("packages/shared/src/crochetValidator.ts"), false);

  const blindQcEffective = blindQcMod.collectEffectiveBlindQcSlaCoveredFiles(ROOT);
  assert.ok(blindQcMod.TRANSITIVE_COVERED_PREFIXES.includes("packages/cloud/src/"));
  assert.ok(blindQcMod.UNRELATED_HUB_IMPORTS.has("packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts"));
  assert.ok(blindQcEffective.includes("packages/cloud/src/services/fulfillment/keptStock.ts"));
  assert.equal(blindQcEffective.includes("packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts"), false);

  const mkRun = (status: number, output: string) => ({
    status,
    output,
    parsed: commonMod.parseTlcOutput(output),
  });
  const okMutant = commonMod.evaluateMutantTlcRun(
    mkRun(12, "Error: Invariant NoSelfReviewEverDecides is violated.\n10 states generated, 5 distinct states found."),
    ["NoSelfReviewEverDecides"],
  );
  assert.equal(okMutant.caught, true);
  assert.equal(okMutant.reason, null);

  const sanyFailMutant = commonMod.evaluateMutantTlcRun(
    mkRun(150, "*** Errors: 1\nParsing or semantic analysis failed."),
    ["NoSelfReviewEverDecides"],
  );
  assert.equal(sanyFailMutant.caught, false);
  assert.match(sanyFailMutant.reason ?? "", /syntax\/semantic\/config error/);

  const deadlockMutant = commonMod.evaluateMutantTlcRun(
    mkRun(11, "Error: Deadlock reached."),
    ["NoSelfReviewEverDecides"],
  );
  assert.equal(deadlockMutant.caught, false);
  assert.match(deadlockMutant.reason ?? "", /Deadlock/);

  const wrongInvMutant = commonMod.evaluateMutantTlcRun(
    mkRun(12, "Error: Invariant TypeOK is violated."),
    ["NoSelfReviewEverDecides"],
  );
  assert.equal(wrongInvMutant.caught, false);
  assert.match(wrongInvMutant.reason ?? "", /violated TypeOK/);

  const uncaughtMutant = commonMod.evaluateMutantTlcRun(
    mkRun(0, "Model checking completed. No error has been found."),
    ["NoSelfReviewEverDecides"],
  );
  assert.equal(uncaughtMutant.caught, false);
  assert.match(uncaughtMutant.reason ?? "", /NOT CAUGHT/);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("NETWORK_FETCH_FORBIDDEN_IN_OFFLINE_BOOTSTRAP");
  };
  try {
    const bootstrapped = await commonMod.bootstrapFormalToolchain(ROOT);
    assert.ok(bootstrapped.javaBin.length > 0);
    assert.ok(fs.existsSync(bootstrapped.tlaJar));
  } finally {
    globalThis.fetch = origFetch;
  }

  const symDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-formal-symlink-"));
  try {
    const symScript = path.join(symDir, "linked-blind-qc-check.mjs");
    fs.symlinkSync(BLIND_QC_SLA_SCRIPT_PATH, symScript);
    const symRun = spawnSync(process.execPath, [symScript, "--cfg-only"], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(symRun.status, 0, `${symRun.stdout}\n${symRun.stderr}`);
    assert.match(symRun.stdout, /\[cfg-only\] Validated BlindQcSla\.tla/);
  } finally {
    fs.rmSync(symDir, { recursive: true, force: true });
  }
});

test("Formal engine closes BlindQcSla sidecar/barrel boundaries, nested TLA+ comments, duplicate ====, Init violations, SANY filenames, and mutant CLI/cfg invariants", async () => {
  const commonMod = (await import(pathToFileURL(FORMAL_COMMON_PATH).href)) as FormalCommonModule;
  const blindQcMod = (await import(pathToFileURL(BLIND_QC_SLA_SCRIPT_PATH).href)) as BlindQcSlaModule;
  const orderSplitMod = (await import(pathToFileURL(ORDER_SPLIT_SCRIPT_PATH).href)) as OrderSplitModule;

  const tmpBlindRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-blindqc-boundary-"));
  try {
    for (const relDir of [
      "packages/cloud/src",
      "packages/shared/src",
      "formal/blind-qc-sla",
      ".agents/skills/verify-blind-qc-sla-formal",
    ]) {
      fs.cpSync(path.join(ROOT, relDir), path.join(tmpBlindRoot, relDir), {
        recursive: true,
        filter: (src) => !src.includes(`${path.sep}__tests__`) && !src.includes(`${path.sep}__repro__`),
      });
    }
    assert.equal(blindQcMod.evaluateBlindQcSlaDrift({ rootDir: tmpBlindRoot, skipSany: true }).ok, true);

    const opsAbs = path.join(tmpBlindRoot, "packages/cloud/src/services/fulfillment/photoReviewOps.ts");
    const origOps = fs.readFileSync(opsAbs, "utf8");
    const unlistedAbs = path.join(tmpBlindRoot, "packages/cloud/src/services/fulfillment/rogueSidecar.ts");
    try {
      fs.writeFileSync(unlistedAbs, "export const rogueVal = 1;\n", "utf8");
      fs.writeFileSync(
        opsAbs,
        `import { rogueVal } from "./rogueSidecar.ts";\nimport "#rogue-subpath";\nimport "./";\nimport type { PatternValidationWarning } from "@wxtz/shared";\nvoid rogueVal;\n${origOps}`,
        "utf8",
      );
      const drift = blindQcMod.evaluateBlindQcSlaDrift({ rootDir: tmpBlindRoot, skipSany: true });
      assert.equal(drift.ok, false);
      assert.ok(drift.sidecarMismatches.some((m) => m.includes("rogueSidecar.ts")));
      assert.ok(drift.sidecarMismatches.some((m) => m.includes('"#rogue-subpath"')));
      assert.ok(drift.sidecarMismatches.some((m) => m.includes('bare directory relative import "./"')));
      assert.ok(drift.sidecarMismatches.some((m) => m.includes("crochetValidator.ts")));
    } finally {
      fs.writeFileSync(opsAbs, origOps, "utf8");
      fs.rmSync(unlistedAbs, { force: true });
    }

    const keptAbs = path.join(tmpBlindRoot, "packages/cloud/src/services/fulfillment/keptStock.ts");
    const origKept = fs.readFileSync(keptAbs, "utf8");
    try {
      fs.writeFileSync(keptAbs, `import ".";\n${origKept}`, "utf8");
      const keptDrift = blindQcMod.evaluateBlindQcSlaDrift({ rootDir: tmpBlindRoot, skipSany: true });
      assert.equal(keptDrift.ok, false);
      assert.ok(keptDrift.sidecarMismatches.some((m) => m.includes("keptStock.ts") && m.includes('"."')));
    } finally {
      fs.writeFileSync(keptAbs, origKept, "utf8");
    }

    const extraCfg = path.join(tmpBlindRoot, "formal/blind-qc-sla/mutants/unregistered_extra.cfg");
    try {
      fs.writeFileSync(extraCfg, "SPECIFICATION Spec\nINVARIANT TypeOK\n", "utf8");
      const regRes = blindQcMod.runBlindQcSlaCheck({ rootDir: tmpBlindRoot, cfgOnly: true, silent: true });
      assert.equal(regRes.ok, false);
      assert.ok(regRes.errors.some((e) => e.includes("Unregistered mutant config 'unregistered_extra.cfg'")));
    } finally {
      fs.rmSync(extraCfg, { force: true });
    }

    const mutantCfg = path.join(tmpBlindRoot, "formal/blind-qc-sla/mutants/allow_self_review.cfg");
    const origMutantCfg = fs.readFileSync(mutantCfg, "utf8");
    try {
      fs.writeFileSync(mutantCfg, "SPECIFICATION SpecNonexistentMutant\nINVARIANT NoSelfReviewEverDecides\n", "utf8");
      const specRes = blindQcMod.runBlindQcSlaCheck({ rootDir: tmpBlindRoot, cfgOnly: true, silent: true });
      assert.equal(specRes.ok, false);
      assert.ok(specRes.errors.some((e) => e.includes("SPECIFICATION SpecNonexistentMutant")));
    } finally {
      fs.writeFileSync(mutantCfg, origMutantCfg, "utf8");
    }

    const conflictCli = blindQcMod.runBlindQcSlaCheck({
      rootDir: tmpBlindRoot,
      cfgOnly: true,
      mainOnly: true,
      onlyMutant: "allow_self_review",
      silent: true,
    });
    assert.equal(conflictCli.ok, false);
    assert.ok(conflictCli.errors.some((e) => e.includes("--main-only cannot be combined with --mutant")));

    const emptyMutantCli = blindQcMod.runBlindQcSlaCheck({
      rootDir: tmpBlindRoot,
      cfgOnly: true,
      onlyMutant: "   ",
      silent: true,
    });
    assert.equal(emptyMutantCli.ok, false);
    assert.ok(emptyMutantCli.errors.some((e) => e.includes("--mutant requires a non-empty mutant config name")));

    const abortedTla = path.join(tmpBlindRoot, "formal/blind-qc-sla/mutants/no_aborted_tx_guard.tla");
    try {
      fs.writeFileSync(
        abortedTla,
        "---- MODULE no_aborted_tx_guard ----\nVARIABLE x\nInit == x = 0\nNext == x' = x\nSpec == Init /\\ [][Next]_x\n====\n",
        "utf8",
      );
      const sanyRes = commonMod.runSanySyntaxCheck(tmpBlindRoot, blindQcMod.RUNNER_CONFIG, { toolchainRootDir: ROOT });
      assert.equal(sanyRes.ok, true, JSON.stringify(sanyRes));
    } finally {
      fs.rmSync(abortedTla, { force: true });
    }
  } finally {
    fs.rmSync(tmpBlindRoot, { recursive: true, force: true });
  }

  const tmpOrderRoot = createTempOrderSplitRepoCopy();
  try {
    const opsAbs = path.join(tmpOrderRoot, "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts");
    const origOps = fs.readFileSync(opsAbs, "utf8");
    try {
      fs.writeFileSync(opsAbs, `import "../douyinCsv/";\n${origOps}`, "utf8");
      const slashDrift = orderSplitMod.evaluateOrderSplitStockDrift({ rootDir: tmpOrderRoot, skipSany: true });
      assert.equal(slashDrift.ok, false);
      assert.ok(slashDrift.sidecarMismatches.some((m) => m.includes('unresolved relative import "../douyinCsv/"')));
    } finally {
      fs.writeFileSync(opsAbs, origOps, "utf8");
    }
  } finally {
    fs.rmSync(tmpOrderRoot, { recursive: true, force: true });
  }

  const tmpTlaDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-tla-lex-"));
  try {
    const cfgPath = path.join(tmpTlaDir, "nested.cfg");
    fs.writeFileSync(
      cfgPath,
      "SPECIFICATION Spec\n(* outer (* inner *) INVARIANT HiddenNestedInv *)\nINVARIANT VisibleInv\n",
      "utf8",
    );
    assert.deepEqual(commonMod.readInvariantsFromCfg(cfgPath), ["VisibleInv"]);

    const dupTla = path.join(tmpTlaDir, "DupDelim.tla");
    fs.writeFileSync(dupTla, "---- MODULE DupDelim ----\nX == 1\n====\nRogue == 2\n====\n", "utf8");
    const delimErrs = commonMod.checkTlaClosingDelimiter(dupTla, "DupDelim.tla");
    assert.equal(delimErrs.length, 1);
    assert.match(delimErrs[0] ?? "", /trailing content after closing ====/);
  } finally {
    fs.rmSync(tmpTlaDir, { recursive: true, force: true });
  }

  const initOut = "Error: Invariant InitialSafety is violated by the initial state:\n/\\ s = 1\n1 states generated, 1 distinct states found.";
  const parsedInit = commonMod.parseTlcOutput(initOut);
  assert.deepEqual(parsedInit.violatedInvs, ["InitialSafety"]);
  const caughtInit = commonMod.evaluateMutantTlcRun({ status: 12, output: initOut, parsed: parsedInit }, ["InitialSafety"]);
  assert.equal(caughtInit.caught, true);
});

test("Formal engine closes SANY preamble/inline-==== lexing, cfg CONSTRAINT/CHECK_DEADLOCK/override smuggling, AST traversal/scheme/escape/barrel laundering, and BlindQcSla helper parity", async () => {
  const commonMod = (await import(pathToFileURL(FORMAL_COMMON_PATH).href)) as FormalCommonModule & {
    buildSharedBarrelExportMap: (rootDir: string) => { ok: boolean; errors: string[] };
  };
  const blindQcMod = (await import(pathToFileURL(BLIND_QC_SLA_SCRIPT_PATH).href)) as BlindQcSlaModule & {
    checkTier1RelativeSidecars: (rootDir?: string) => string[];
  };
  const dispatchMod = (await import(pathToFileURL(DISPATCH_SCRIPT_PATH).href)) as DispatchReshipModule & {
    checkModelConstantParity: (rootDir?: string) => string[];
    validateMutantConfigs: (mutantsDir: string, targetMutant?: string | null) => { ok: boolean; files: string[]; errors: string[] };
  };
  const orderSplitMod = (await import(pathToFileURL(ORDER_SPLIT_SCRIPT_PATH).href)) as OrderSplitModule;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-interrogate-tla-"));
  try {
    const preTla = path.join(tmpDir, "Preamble.tla");
    fs.writeFileSync(
      preTla,
      "Preamble (*\n---- MODULE Preamble ----\nX == 1\n====\n*)\nRogue == @@@\n====\n",
      "utf8",
    );
    assert.ok(commonMod.checkTlaClosingDelimiter(preTla, "Preamble.tla").some((e) => e.includes("trailing content after closing ====")));

    const inlineTla = path.join(tmpDir, "InlineEnd.tla");
    fs.writeFileSync(inlineTla, "---- MODULE InlineEnd ----\nSpec == TRUE ====\nRogue == @@@\n", "utf8");
    assert.ok(commonMod.checkTlaClosingDelimiter(inlineTla, "InlineEnd.tla").some((e) => e.includes("inline closing ====")));

    const smuggledCfg = path.join(tmpDir, "smuggled.cfg");
    fs.writeFileSync(smuggledCfg, "SPECIFICATION Spec\nINVARIANTS TypeOK CONSTRAINT\n  HiddenInv\n", "utf8");
    assert.deepEqual(commonMod.readInvariantsFromCfg(smuggledCfg), ["TypeOK"]);

    const multiCfg = path.join(tmpDir, "multi.cfg");
    fs.writeFileSync(multiCfg, "SPECIFICATION Spec\nINVARIANT\n  TypeOK\n  SecondInv\n", "utf8");
    assert.deepEqual(commonMod.readInvariantsFromCfg(multiCfg), ["TypeOK", "SecondInv"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const singleTargetRes = blindQcMod.runBlindQcSlaCheck({ cfgOnly: true, onlyMutant: "allow_self_review", silent: true }) as {
    ok: boolean;
    validation?: { mutantFiles: string[] };
  };
  assert.equal(singleTargetRes.ok, true);
  assert.deepEqual(singleTargetRes.validation?.mutantFiles, ["allow_self_review.cfg"]);

  const mutCopyDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-mut-target-"));
  try {
    fs.cpSync(path.join(ROOT, "formal/dispatch-reship/mutants"), mutCopyDir, { recursive: true });
    fs.writeFileSync(path.join(mutCopyDir, "no_wal_stuck_fail_closed.cfg"), "SPECIFICATION Spec\n(* unclosed\n", "utf8");
    fs.writeFileSync(path.join(mutCopyDir, "rogue_unregistered.cfg"), "SPECIFICATION Spec\n", "utf8");
    assert.equal(dispatchMod.validateMutantConfigs(mutCopyDir, "no_wal_stuck_fail_closed").ok, false);
    assert.equal(dispatchMod.validateMutantConfigs(mutCopyDir, "rogue_unregistered").ok, false);
  } finally {
    fs.rmSync(mutCopyDir, { recursive: true, force: true });
  }

  const tmpBlind = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-blindqc-interrogate-"));
  try {
    for (const relDir of [
      "packages/cloud/src",
      "packages/shared/src",
      "formal/blind-qc-sla",
      ".agents/skills/verify-blind-qc-sla-formal",
    ]) {
      fs.cpSync(path.join(ROOT, relDir), path.join(tmpBlind, relDir), {
        recursive: true,
        filter: (src) => !src.includes(`${path.sep}__tests__`) && !src.includes(`${path.sep}__repro__`),
      });
    }
    const baseCfgPath = path.join(tmpBlind, "formal/blind-qc-sla/BlindQcSla.cfg");
    const baseTlaPath = path.join(tmpBlind, "formal/blind-qc-sla/BlindQcSla.tla");
    const origCfg = fs.readFileSync(baseCfgPath, "utf8");
    const origTla = fs.readFileSync(baseTlaPath, "utf8");
    try {
      fs.writeFileSync(baseCfgPath, `${origCfg}\nCHECK_DEADLOCK FALSE\n`, "utf8");
      const dlOff = blindQcMod.evaluateBlindQcSlaDrift({ rootDir: tmpBlind, skipSany: true });
      assert.equal(dlOff.ok, false);
      assert.ok(dlOff.cfgMismatches.some((e) => e.includes("CHECK_DEADLOCK FALSE")));

      fs.writeFileSync(baseCfgPath, `${origCfg}\nCONSTRAINT TypeOK\n`, "utf8");
      const cPrune = blindQcMod.evaluateBlindQcSlaDrift({ rootDir: tmpBlind, skipSany: true });
      assert.equal(cPrune.ok, false);
      assert.ok(cPrune.cfgMismatches.some((e) => e.includes("CONSTRAINT pruning")));

      fs.writeFileSync(
        baseCfgPath,
        origCfg.replace("G_BlockSelfReview = TRUE", "G_BlockSelfReview = FALSE\n  NoSelfReviewEverDecides <- TypeOK"),
        "utf8",
      );
      const ovRes = blindQcMod.evaluateBlindQcSlaDrift({ rootDir: tmpBlind, skipSany: true });
      assert.equal(ovRes.ok, false);
      assert.ok(ovRes.cfgMismatches.some((e) => e.includes("overrides protected invariant/spec operator 'NoSelfReviewEverDecides'")));

      fs.writeFileSync(baseCfgPath, origCfg.replace("SPECIFICATION Spec", "SPECIFICATION MissingMainSpec"), "utf8");
      fs.writeFileSync(baseTlaPath, origTla.replace(/NoSelfReviewEverDecides\s*==[\s\S]*?(?=\nSlaTimeoutNeverAutoApproves\s*==)/, "\n"), "utf8");
      const gutted = blindQcMod.evaluateBlindQcSlaDrift({ rootDir: tmpBlind, skipSany: true });
      assert.equal(gutted.ok, false);
      assert.ok(gutted.cfgMismatches.some((e) => e.includes("SPECIFICATION MissingMainSpec")));
      assert.ok(gutted.cfgMismatches.some((e) => e.includes("missing required invariant operator 'NoSelfReviewEverDecides'")));
    } finally {
      fs.writeFileSync(baseCfgPath, origCfg, "utf8");
      fs.writeFileSync(baseTlaPath, origTla, "utf8");
    }

    const opsAbs = path.join(tmpBlind, "packages/cloud/src/services/fulfillment/photoReviewOps.ts");
    const origOps = fs.readFileSync(opsAbs, "utf8");
    try {
      fs.writeFileSync(
        opsAbs,
        [
          'import "./nonexistent/..";',
          'import "../fulfillment/.";',
          'import "FILE:///tmp/outside.mjs";',
          'import "data:text/javascript,export%20const%20x=1";',
          'import "C:/Windows/Temp/rogue.ts";',
          'import "./\\u006beptStock.ts";',
          origOps,
        ].join("\n"),
        "utf8",
      );
      const specErrs = blindQcMod.evaluateBlindQcSlaDrift({ rootDir: tmpBlind, skipSany: true }).sidecarMismatches;
      assert.ok(specErrs.some((e) => e.includes('"./nonexistent/.."')));
      assert.ok(specErrs.some((e) => e.includes('"../fulfillment/."')));
      assert.ok(specErrs.some((e) => e.includes('"FILE:///tmp/outside.mjs"')));
      assert.ok(specErrs.some((e) => e.includes('"data:text/javascript,export%20const%20x=1"')));
      assert.ok(specErrs.some((e) => e.includes('"C:/Windows/Temp/rogue.ts"')));
      assert.ok(specErrs.some((e) => e.includes("escaped or template module specifier")));
    } finally {
      fs.writeFileSync(opsAbs, origOps, "utf8");
    }

    const barrelAbs = path.join(tmpBlind, "packages/shared/src/index.ts");
    const origBarrel = fs.readFileSync(barrelAbs, "utf8");
    const newHelperAbs = path.join(tmpBlind, "packages/shared/src/newBuyerHelper.ts");
    try {
      fs.writeFileSync(newHelperAbs, 'import { REGION_LABELS } from "./regions.ts";\nexport const h = REGION_LABELS;\n', "utf8");
      fs.writeFileSync(barrelAbs, `${origBarrel}\nexport * from "./newBuyerHelper.ts";\n`, "utf8");
      assert.equal(blindQcMod.evaluateBlindQcSlaDrift({ rootDir: tmpBlind, skipSany: true }).ok, true);
    } finally {
      fs.writeFileSync(barrelAbs, origBarrel, "utf8");
      fs.rmSync(newHelperAbs, { force: true });
    }

    const keptAbs = path.join(tmpBlind, "packages/cloud/src/services/fulfillment/keptStock.ts");
    const origKept = fs.readFileSync(keptAbs, "utf8");
    try {
      fs.writeFileSync(keptAbs, `import ".";\n${origKept}`, "utf8");
      assert.ok(blindQcMod.checkTier1RelativeSidecars(tmpBlind).some((e) => e.includes("keptStock.ts") && e.includes('"."')));
    } finally {
      fs.writeFileSync(keptAbs, origKept, "utf8");
    }
  } finally {
    fs.rmSync(tmpBlind, { recursive: true, force: true });
  }

  const tmpDisp = createTempDispatchRepoCopy();
  try {
    const kernelAbs = path.join(tmpDisp, "packages/workstation/src/kernel/dispatchReship.kernel.ts");
    const origKernel = fs.readFileSync(kernelAbs, "utf8");
    try {
      fs.writeFileSync(
        kernelAbs,
        `import "@wxtz/shared/../../cloud/src/services/douyinCsv.ts";\nimport "../../../cloud/src/kit/db.ts";\n${origKernel}`,
        "utf8",
      );
      const xws = dispatchMod.evaluateFormalDrift({ rootDir: tmpDisp, skipSany: true });
      assert.equal(xws.ok, false);
      assert.ok(xws.sidecarMismatches.some((e) => e.includes('escaping "@wxtz/shared" subpath')));
      assert.ok(xws.sidecarMismatches.some((e) => e.includes("crosses workspace boundary")));
    } finally {
      fs.writeFileSync(kernelAbs, origKernel, "utf8");
    }

    const dispTlaAbs = path.join(tmpDisp, "formal/dispatch-reship/DispatchReship.tla");
    const origDispTla = fs.readFileSync(dispTlaAbs, "utf8");
    try {
      fs.writeFileSync(dispTlaAbs, origDispTla.replace("  /\\ reshipCount < 2\n  /\\ overdue", "  /\\ reshipCount <= 0\n  /\\ overdue"), "utf8");
      assert.ok(dispatchMod.checkModelConstantParity(tmpDisp).some((e) => e.includes("InAutoReshipQueue")));
    } finally {
      fs.writeFileSync(dispTlaAbs, origDispTla, "utf8");
    }
  } finally {
    fs.rmSync(tmpDisp, { recursive: true, force: true });
  }

  const tmpOrder = createTempOrderSplitRepoCopy();
  try {
    const barrelAbs = path.join(tmpOrder, "packages/shared/src/index.ts");
    const colAbs = path.join(tmpOrder, "packages/shared/src/collections.ts");
    const stockAbs = path.join(tmpOrder, "packages/cloud/src/kit/stockLock.ts");
    fs.appendFileSync(colAbs, '\nexport * from "./crochetValidator.ts";\n', "utf8");
    fs.writeFileSync(
      barrelAbs,
      `import "./crochetValidator.ts";\nexport * as launderedCollections from "./collections.ts";\n${fs.readFileSync(barrelAbs, "utf8")}`,
      "utf8",
    );
    fs.writeFileSync(stockAbs, `import { launderedCollections } from "@wxtz/shared";\nvoid launderedCollections;\n${fs.readFileSync(stockAbs, "utf8")}`, "utf8");
    const built = commonMod.buildSharedBarrelExportMap(tmpOrder);
    assert.equal(built.ok, false);
    const ordDrift = orderSplitMod.evaluateOrderSplitStockDrift({ rootDir: tmpOrder, skipSany: true });
    assert.equal(ordDrift.ok, false);
    assert.ok(ordDrift.sidecarMismatches.some((e) => e.includes("crochetValidator.ts") && e.includes("launderedCollections")));
  } finally {
    fs.rmSync(tmpOrder, { recursive: true, force: true });
  }

  type BypassCasesModule = {
    withSandboxMutations: <T>(
      sandboxDir: string,
      mutations: ReadonlyArray<{ kind: string; relPath: string; content?: string }>,
      fn: () => T,
    ) => T;
    withSandboxMutationsAsync: <T>(
      sandboxDir: string,
      mutations: ReadonlyArray<{ kind: string; relPath: string; content?: string }>,
      fn: () => Promise<T>,
    ) => Promise<T>;
  };
  const bypassCasesMod = (await import(pathToFileURL(path.join(AUDIT_DIR, "bypass-range-cases.mjs")).href)) as BypassCasesModule;
  const tmpBinSandbox = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bin-snapshot-"));
  try {
    const binDir = path.join(tmpBinSandbox, ".tools/formal");
    fs.mkdirSync(binDir, { recursive: true });
    const jarPath = path.join(binDir, "mock.jar");
    const rawBytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x50, 0x4b, 0x03, 0x04, 0xc3, 0x28]);
    fs.writeFileSync(jarPath, rawBytes, { mode: 0o755 });
    const origMode = fs.statSync(jarPath).mode & 0o777;
    bypassCasesMod.withSandboxMutations(tmpBinSandbox, [{ kind: "remove", relPath: ".tools/formal" }], () => {
      assert.equal(fs.existsSync(binDir), false);
    });
    assert.equal(Buffer.compare(fs.readFileSync(jarPath), rawBytes), 0);
    assert.equal(fs.statSync(jarPath).mode & 0o777, origMode);

    await bypassCasesMod.withSandboxMutationsAsync(tmpBinSandbox, [{ kind: "remove", relPath: ".tools/formal/mock.jar" }], async () => {
      assert.equal(fs.existsSync(jarPath), false);
    });
    assert.equal(Buffer.compare(fs.readFileSync(jarPath), rawBytes), 0);
    assert.equal(fs.statSync(jarPath).mode & 0o777, origMode);
  } finally {
    fs.rmSync(tmpBinSandbox, { recursive: true, force: true });
  }

  const p0Mod = (await import(pathToFileURL(path.join(AUDIT_DIR, "bypass-range-p0.mjs")).href)) as {
    B39_TS7_PROBES: ReadonlyArray<{ subId: string; relPath: string; expectedKind: string }>;
    B39_ADMIN_HTML_PROBES: ReadonlyArray<{ subId: string; expectedKind: string }>;
  };
  const b39RelPaths = new Set(p0Mod.B39_TS7_PROBES.map((p) => p.relPath));
  assert.equal(b39RelPaths.size, p0Mod.B39_TS7_PROBES.length, "Every B39 TS7 probe must use a distinct relPath");
  assert.equal(p0Mod.B39_ADMIN_HTML_PROBES.length, 3, "Expected 3 uncoupled B39 parse5 Admin index.html probes");
});

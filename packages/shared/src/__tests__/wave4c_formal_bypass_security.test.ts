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
  TRANSITIVE_COVERED_PREFIXES: readonly string[];
  UNRELATED_HUB_IMPORTS: Set<string>;
  collectEffectiveBlindQcSlaCoveredFiles: (rootDir?: string) => string[];
  evaluateBlindQcSlaDrift: (opts?: {
    rootDir?: string;
    skipSany?: boolean;
  }) => StructuralDriftReport;
};

type FormalCommonModule = {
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

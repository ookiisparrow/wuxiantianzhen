import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DISPATCH_SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-dispatch-reship.mjs");
const ORDER_SPLIT_SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-order-split-stock.mjs");
const BYPASS_RANGE_SCRIPT = path.join(ROOT, "scripts/audit/bypass-range.mjs");
const AUDIT_DIR = path.join(ROOT, "scripts/audit");
const LEXER_SCRIPT_PATH = path.join(ROOT, "scripts/audit/js-lexer.mjs");

type DispatchFormalDriftReport = {
  ok: boolean;
  hasDrift: boolean;
  coveredHashMatched: boolean;
  staleSyncCommits: string[];
  committedDiff: string;
};

type DispatchReshipModule = {
  evaluateFormalDrift: (opts?: {
    rootDir?: string;
    syncCommit?: string;
    skipGit?: boolean;
  }) => DispatchFormalDriftReport;
};

type OrderSplitDriftReport = {
  ok: boolean;
  hasDrift: boolean;
  coveredHashMatched: boolean;
  staleSyncCommits: string[];
  committedDiff: string;
};

type OrderSplitModule = Record<string, unknown> & {
  collectEffectiveOrderSplitCoveredFiles: (rootDir?: string) => string[];
  computeCoveredFilesHash: (rootDir?: string) => string;
  evaluateOrderSplitStockDrift: (opts?: {
    rootDir?: string;
    syncCommit?: string;
    skipGit?: boolean;
    skipSany?: boolean;
  }) => OrderSplitDriftReport;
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

test("T17d.1 (R2-02): check-dispatch-reship.mjs catches pre-gate polarity flips across cruiseAndStockOps/cdpAutoReshipOps/cdpCatalogAndPullOps and zeroed matchedActiveRefundCount, and check-order-split-stock.mjs covers dispatch.ts, routes/system.ts, and systemOpsService.ts", async () => {
  const dispatchMod = (await import(pathToFileURL(DISPATCH_SCRIPT_PATH).href)) as DispatchReshipModule;
  const orderSplitMod = (await import(pathToFileURL(ORDER_SPLIT_SCRIPT_PATH).href)) as OrderSplitModule;
  const { lexJsTs } = (await import(pathToFileURL(LEXER_SCRIPT_PATH).href)) as JsLexerModule;

  const tmpDispatchRoot = createTempDispatchRepoCopy();
  try {
    const baseDispatch = dispatchMod.evaluateFormalDrift({ rootDir: tmpDispatchRoot, skipGit: true });
    assert.equal(baseDispatch.ok, true, `Expected clean baseline DispatchReship drift, got ${JSON.stringify(baseDispatch)}`);

    const dispatchMutations: ReadonlyArray<readonly [string, string, string, string]> = [
      [
        "cruiseAndStockOps.ts G_PreGateWalReconcile_autocancel polarity flip",
        "packages/workstation/src/engine/cruiseAndStockOps.ts",
        "deps.opts.egoDriver.hasPendingDispatchCheckpoint()) await deps.opts.egoDriver.reconcilePendingDispatchWal(false);",
        "!deps.opts.egoDriver.hasPendingDispatchCheckpoint()) await deps.opts.egoDriver.reconcilePendingDispatchWal(false);",
      ],
      [
        "cdpAutoReshipOps.ts G_PreGateWalReconcile_reship polarity flip",
        "packages/workstation/src/drivers/cdpAutoReshipOps.ts",
        "if (deps.hasPendingDispatchCheckpoint() || hasSubmittingDispatchCheckpoint(deps.walPath)) {",
        "if (!deps.hasPendingDispatchCheckpoint() && !hasSubmittingDispatchCheckpoint(deps.walPath)) {",
      ],
      [
        "cdpCatalogAndPullOps.ts G_PreGateWalReconcile_pull polarity flip",
        "packages/workstation/src/drivers/cdpCatalogAndPullOps.ts",
        "if (!opts?.skipPrePullWalReconcile && deps.hasPendingDispatchCheckpoint()) await deps.reconcilePendingDispatchWal(false);",
        "if (!opts?.skipPrePullWalReconcile && !deps.hasPendingDispatchCheckpoint()) await deps.reconcilePendingDispatchWal(false);",
      ],
      [
        "cdpAutoReshipOps.ts G_ReshipLiveRefundCheck zeroed matchedActiveRefundCount",
        "packages/workstation/src/drivers/cdpAutoReshipOps.ts",
        "matchedActiveRefundCount: matchedRows.length,",
        "matchedActiveRefundCount: 0 * matchedRows.length,",
      ],
    ];

    for (const [label, relFile, search, replace] of dispatchMutations) {
      const absFile = path.join(tmpDispatchRoot, relFile);
      const orig = fs.readFileSync(absFile, "utf8");
      try {
        const mutated = orig.replace(search, replace);
        assert.notEqual(mutated, orig, `Expected target expression for [${label}] in ${relFile}`);
        fs.writeFileSync(absFile, mutated, "utf8");
        const report = dispatchMod.evaluateFormalDrift({ rootDir: tmpDispatchRoot, skipGit: true });
        assert.equal(report.ok, false, `evaluateFormalDrift must reject [${label}]`);
      } finally {
        fs.writeFileSync(absFile, orig, "utf8");
      }
    }
  } finally {
    fs.rmSync(tmpDispatchRoot, { recursive: true, force: true });
  }

  const orderSplitCode = lexJsTs(fs.readFileSync(ORDER_SPLIT_SCRIPT_PATH, "utf8")).codeNoComments;
  const exportedDenylist = orderSplitMod.UNRELATED_HUB_IMPORTS;
  if (exportedDenylist instanceof Set) {
    assert.equal(
      exportedDenylist.has("packages/cloud/src/services/dispatch.ts"),
      false,
      "UNRELATED_HUB_IMPORTS Set must not exclude packages/cloud/src/services/dispatch.ts",
    );
  } else if (Array.isArray(exportedDenylist)) {
    assert.equal(
      exportedDenylist.includes("packages/cloud/src/services/dispatch.ts"),
      false,
      "UNRELATED_HUB_IMPORTS array must not exclude packages/cloud/src/services/dispatch.ts",
    );
  }
  for (const m of orderSplitCode.matchAll(
    /UNRELATED_HUB_IMPORTS\s*=\s*(?:Object\.freeze\s*\(\s*)?(?:new\s+Set\s*\(\s*)?\[\s*([\s\S]*?)\]/g,
  )) {
    assert.equal(
      (m[1] ?? "").includes("packages/cloud/src/services/dispatch.ts"),
      false,
      "check-order-split-stock.mjs UNRELATED_HUB_IMPORTS must not list packages/cloud/src/services/dispatch.ts",
    );
  }

  const requiredOrderSplitFiles = [
    "packages/cloud/src/services/dispatch.ts",
    "packages/cloud/src/runtime/routes/system.ts",
    "packages/cloud/src/services/systemOpsService.ts",
  ] as const;
  const effectiveCovered = orderSplitMod.collectEffectiveOrderSplitCoveredFiles(ROOT);
  for (const reqRel of requiredOrderSplitFiles) {
    assert.ok(
      effectiveCovered.includes(reqRel),
      `collectEffectiveOrderSplitCoveredFiles(ROOT) must include ${reqRel}`,
    );
  }

  const tmpOrderSplitRoot = createTempOrderSplitRepoCopy();
  try {
    const baseHash = orderSplitMod.computeCoveredFilesHash(tmpOrderSplitRoot);
    const baseDrift = orderSplitMod.evaluateOrderSplitStockDrift({
      rootDir: tmpOrderSplitRoot,
      skipGit: true,
      skipSany: true,
    });
    assert.equal(baseDrift.ok, true, `Expected clean baseline OrderSplitStock drift, got ${JSON.stringify(baseDrift)}`);

    for (const reqRel of requiredOrderSplitFiles) {
      const absTarget = path.join(tmpOrderSplitRoot, reqRel);
      const orig = fs.readFileSync(absTarget, "utf8");
      try {
        fs.writeFileSync(absTarget, `${orig}\nexport const __r202OrderSplitProbe = 1;\n`, "utf8");
        const mutatedHash = orderSplitMod.computeCoveredFilesHash(tmpOrderSplitRoot);
        assert.notEqual(mutatedHash, baseHash, `Mutating ${reqRel} must change OrderSplitStock covered SHA-256`);
        const mutatedDrift = orderSplitMod.evaluateOrderSplitStockDrift({
          rootDir: tmpOrderSplitRoot,
          skipGit: true,
          skipSany: true,
        });
        assert.equal(mutatedDrift.ok, false, `Mutating ${reqRel} must fail evaluateOrderSplitStockDrift`);
      } finally {
        fs.writeFileSync(absTarget, orig, "utf8");
      }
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

test("Stale SYNC_COMMIT fails drift even when covered SHA-256 matches for both DispatchReship and OrderSplitStock", async () => {
  const dispatchMod = (await import(pathToFileURL(DISPATCH_SCRIPT_PATH).href)) as DispatchReshipModule;
  const orderSplitMod = (await import(pathToFileURL(ORDER_SPLIT_SCRIPT_PATH).href)) as OrderSplitModule;

  const staleDispatch = dispatchMod.evaluateFormalDrift({ rootDir: ROOT, syncCommit: "ef4e1fa" });
  assert.equal(staleDispatch.ok, false);
  assert.equal(staleDispatch.coveredHashMatched, true);
  assert.ok(staleDispatch.staleSyncCommits.length > 0);
  assert.ok(staleDispatch.committedDiff.length > 0);

  const staleOrderSplit = orderSplitMod.evaluateOrderSplitStockDrift({
    rootDir: ROOT,
    syncCommit: "ef4e1fa",
    skipSany: true,
  });
  assert.equal(staleOrderSplit.ok, false);
  assert.equal(staleOrderSplit.coveredHashMatched, true);
  assert.ok(staleOrderSplit.staleSyncCommits.length > 0);
  assert.ok(staleOrderSplit.committedDiff.length > 0);
});

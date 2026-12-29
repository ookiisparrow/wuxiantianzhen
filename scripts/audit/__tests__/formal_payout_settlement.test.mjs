import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  COVERED_FILES,
  MUTANT_EXPECTATIONS,
  REQUIRED_MAIN_INVARIANTS,
  SYNC_COMMIT,
  SYNC_COVERED_SHA256,
  TIER1_ALLOWED_SUPPORT_IMPORTS,
  TIER2_SHELL_GUARDS,
  checkSkillSyncParity,
  checkTier1RelativeSidecars,
  checkTier2ShellGuards,
  collectEffectivePayoutSettlementCoveredFiles,
  computeCoveredFilesHash,
  evaluatePayoutSettlementDrift,
  readInvariantsFromCfg,
  runPayoutSettlementCheck,
  validatePayoutSettlementConfigs,
} from "../../formal/check-payout-settlement.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const MODEL_DIR = "formal/payout-settlement";
const VIEW_REL = `${MODEL_DIR}/view.mjs`;
const SKILL_REL = ".agents/skills/verify-payout-settlement-formal/SKILL.md";
const ALLOWED_VIEW_EXPORTS = ["colors", "group", "state", "step", "title"];
const ALLOWED_COLORS = new Set(["blue", "orange", "purple", "yellow", "teal", "tan", "pink"]);
const FORBIDDEN_BUZZWORDS = [
  "赋能", "抓手", "闭环", "颗粒度", "对齐", "心智", "打法", "生态位",
  "降维", "沉淀", "底层逻辑", "组合拳", "赛道", "拉通", "矩阵", "天花板",
  "护城河", "痛点", "痒点", "爽点", "复盘", "发力", "串联", "联动",
  "透传", "倒逼", "提效", "降本", "生态", "链路", "口径", "画像",
  "协同", "范式", "维度", "机制化", "中台", "基建", "心流", "收口",
];

function stripTlaComments(src) {
  return src.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\\\*[^\n]*/g, "");
}

function parseNextActions(tlaSrc) {
  const match = stripTlaComments(tlaSrc).match(/^Next\s*==([\s\S]*?)(?=^\w+\s*==|^={4,}|$(?![\r\n]))/m);
  assert.ok(match, "Next definition must exist in .tla");
  const out = [];
  for (const raw of match[1].split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("\\/")) continue;
    const body = line.slice(2).trim();
    const ex = body.match(/\\E\s+[^:]+:\s*([A-Za-z_][A-Za-z0-9_]*)/);
    if (ex) { out.push(ex[1]); continue; }
    const plain = body.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
    if (plain) out.push(plain[1]);
  }
  return [...new Set(out)];
}

function parseTypeOkEnums(tlaSrc) {
  const match = stripTlaComments(tlaSrc).match(/^TypeOK\s*==([\s\S]*?)(?=^\w+\s*==|^={4,})/m);
  assert.ok(match, "TypeOK definition must exist in .tla");
  const out = {};
  const re = /([A-Za-z_][A-Za-z0-9_]*)\s*\\in\s*(?:\[\s*[A-Za-z_][A-Za-z0-9_]*\s*->\s*)?\{([^}]+)\}/g;
  for (const m of match[1].matchAll(re)) {
    const vals = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    if (vals.length > 0) out[m[1]] = [...new Set(vals)];
  }
  return out;
}

function validateMermaidStructure(mermaidText) {
  assert.match(mermaidText, /^---\ntitle: ".+"\n---\nstateDiagram-v2\n/);
  assert.ok(!/<\/?[A-Za-z][^>]*>/.test(mermaidText), "Mermaid must not contain raw HTML tags");
  assert.ok(!/\[\[/.test(mermaidText), "Mermaid must not contain unescaped double brackets");
  assert.ok(!/::/.test(mermaidText), "Mermaid must not contain double colons");
  assert.ok(!/\bundefined\b|\bNaN\b|\[object Object\]/.test(mermaidText), "Mermaid must not leak JS sentinel values");
  assert.equal((mermaidText.match(/\{/g) ?? []).length, (mermaidText.match(/\}/g) ?? []).length, "Mermaid braces must be balanced");
  const declaredIds = new Set();
  const edges = [];
  for (const raw of mermaidText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line === "---" || line.startsWith("title:") || line === "stateDiagram-v2") continue;
    if (line === "}" || line === "--" || line.startsWith("direction ")) continue;
    if (line.startsWith("classDef ") || line.startsWith("class ")) continue;
    const stateMatch = line.match(/^state\s+"([^"]*)"\s+as\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\{)?$/);
    if (stateMatch) { declaredIds.add(stateMatch[2]); continue; }
    const edgeMatch = line.match(/^(\[\*\]|[A-Za-z_][A-Za-z0-9_]*)\s+-->\s+([A-Za-z_][A-Za-z0-9_]*)(?::\s+(.+))?$/);
    if (edgeMatch) { edges.push({ from: edgeMatch[1], to: edgeMatch[2] }); continue; }
    assert.fail(`Unexpected Mermaid line: ${line}`);
  }
  assert.ok(declaredIds.size > 0);
  assert.ok(edges.length > 0);
  for (const edge of edges) {
    if (edge.from !== "[*]") assert.ok(declaredIds.has(edge.from), `Undeclared edge source: ${edge.from}`);
    assert.ok(declaredIds.has(edge.to), `Undeclared edge target: ${edge.to}`);
  }
}

function makeTempModelCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-payout-formal-test-"));
  const targetModel = path.join(dir, MODEL_DIR);
  fs.mkdirSync(path.join(targetModel, "mutants"), { recursive: true });
  for (const f of ["PayoutSettlement.tla", "PayoutSettlement.cfg", "statechart.mmd"]) {
    fs.copyFileSync(path.join(ROOT, MODEL_DIR, f), path.join(targetModel, f));
  }
  for (const f of fs.readdirSync(path.join(ROOT, MODEL_DIR, "mutants"))) {
    fs.copyFileSync(path.join(ROOT, MODEL_DIR, "mutants", f), path.join(targetModel, "mutants", f));
  }
  const skillDest = path.join(dir, SKILL_REL);
  fs.mkdirSync(path.dirname(skillDest), { recursive: true });
  fs.copyFileSync(path.join(ROOT, SKILL_REL), skillDest);
  return dir;
}

function createTempPayoutRepoCopy() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-payout-dual-tier-"));
  for (const relDir of [
    "packages/cloud/src",
    "packages/shared/src",
    "formal/payout-settlement",
    ".agents/skills/verify-payout-settlement-formal",
  ]) {
    fs.cpSync(path.join(ROOT, relDir), path.join(tmpRoot, relDir), {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}__tests__`) && !src.includes(`${path.sep}__repro__`),
    });
  }
  return tmpRoot;
}

test("PayoutSettlement mutant registration covers >= 3 mutants and all 4 safety invariants", () => {
  const names = Object.keys(MUTANT_EXPECTATIONS);
  assert.ok(names.length >= 3, `Expected >= 3 mutants, got ${names.length}`);
  const coveredSafety = new Set(Object.values(MUTANT_EXPECTATIONS).flat());
  for (const inv of REQUIRED_MAIN_INVARIANTS) {
    if (inv === "TypeOK") continue;
    assert.ok(coveredSafety.has(inv), `No mutant targets safety invariant ${inv}`);
  }
  assert.ok(COVERED_FILES.includes("packages/cloud/src/services/supplyAndPayout.ts"));
  assert.ok(COVERED_FILES.includes("packages/cloud/src/kit/ledger.ts"));
  const effectiveCovered = collectEffectivePayoutSettlementCoveredFiles(ROOT);
  for (const name of names) {
    assert.ok(effectiveCovered.includes(`${MODEL_DIR}/mutants/${name}.cfg`), `Missing ${name}.cfg in effective covered files`);
  }
  assert.equal(effectiveCovered.length, 10);
  assert.equal(TIER1_ALLOWED_SUPPORT_IMPORTS.size, 18);
  assert.equal(TIER2_SHELL_GUARDS.length, 12);
  for (const dropped of [
    "packages/cloud/src/kit/db.ts",
    "packages/cloud/src/kit/config.ts",
    "packages/cloud/src/kit/transition.ts",
    "packages/cloud/src/kit/worldInvariants.ts",
    "packages/shared/src/schemas.ts",
    "packages/shared/src/status.ts",
    "packages/shared/src/stateWatch.ts",
    "packages/shared/src/crochetValidator.ts",
  ]) {
    assert.equal(effectiveCovered.includes(dropped), false, `Expected ${dropped} excluded from non-transitive Tier-1 hash`);
  }
});

test("PayoutSettlement dual-tier guards: zero false drift on benign/peripheral edits and fail-closed on Tier-1, sidecar, and Tier-2 mutations", () => {
  const tmpRoot = createTempPayoutRepoCopy();
  try {
    const baseHash = computeCoveredFilesHash(tmpRoot);
    const baseDrift = evaluatePayoutSettlementDrift({ rootDir: tmpRoot, skipGit: true, skipSany: true });
    assert.equal(baseDrift.ok, true, JSON.stringify(baseDrift));

    const benignTargets = [
      ...TIER2_SHELL_GUARDS.map((g) => g.file),
      "packages/shared/src/schemas.ts",
      "packages/shared/src/crochetValidator.ts",
      "packages/shared/src/doudian/orderIdentity.ts",
    ];
    for (const rel of benignTargets) {
      const abs = path.join(tmpRoot, rel);
      const orig = fs.readFileSync(abs, "utf8");
      try {
        fs.writeFileSync(abs, `${orig}\n// benign unrelated edit\nexport const __payoutBenignProbe = 1;\n`, "utf8");
        assert.equal(computeCoveredFilesHash(tmpRoot), baseHash);
        const benignDrift = evaluatePayoutSettlementDrift({ rootDir: tmpRoot, skipGit: true, skipSany: true });
        assert.equal(benignDrift.ok, true, `Benign edit in ${rel} must produce 0 false drift`);
      } finally {
        fs.writeFileSync(abs, orig, "utf8");
      }
    }

    const tier1Mutations = [
      [
        "supplyAndPayout.ts drop confirm lease fence on Phase 2 commit",
        "packages/cloud/src/services/supplyAndPayout.ts",
        'if (!curBatch || curBatch.status !== "confirming" || curBatch.confirmLeaseOwner !== leaseOwner) {',
        'if (!curBatch) {',
      ],
      [
        "supplyAndPayout.ts drop voided batch guard in confirmSettlementBatchPaid",
        "packages/cloud/src/services/supplyAndPayout.ts",
        'const cur = await loadSettlementBatch(tx, cleanBatchId, "结款批次已作废，不可确认打款");',
        "const cur = await loadSettlementBatch(tx, cleanBatchId);",
      ],
      [
        "supplyAndPayout.ts drop hasPayoutLedgerEntryTx bounce check",
        "packages/cloud/src/services/supplyAndPayout.ts",
        'if (item.status === "paid" || (await hasPayoutLedgerEntryTx(tx, cleanBatchId, item))) {',
        'if (item.status === "paid") {',
      ],
      [
        "ledger.ts skip assertBalancedLines in postLedgerEntry",
        "packages/cloud/src/kit/ledger.ts",
        "assertBalancedLines(entry.lines);",
        "void entry.lines;",
      ],
      [
        "ledger.ts drop idempotent tx.get dedup in postLedgerEntry",
        "packages/cloud/src/kit/ledger.ts",
        "if (await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryToInsert._id)) return { posted: false, alreadyExists: true };",
        "void entryToInsert._id;",
      ],
    ];
    for (const [label, rel, search, replace] of tier1Mutations) {
      const abs = path.join(tmpRoot, rel);
      const orig = fs.readFileSync(abs, "utf8");
      const mutated = orig.replace(search, replace);
      assert.notEqual(mutated, orig, `Expected target for [${label}]`);
      try {
        fs.writeFileSync(abs, mutated, "utf8");
        const drift = evaluatePayoutSettlementDrift({ rootDir: tmpRoot, skipGit: true, skipSany: true });
        assert.equal(drift.ok, false, `Tier-1 must reject [${label}]`);
        assert.match(drift.coveredHashMismatch ?? "", /SHA-256 mismatch/);
      } finally {
        fs.writeFileSync(abs, orig, "utf8");
      }
    }

    const tier2Mutations = [
      [
        "ids.ts non-deterministic ledgerKeyPayout",
        "packages/cloud/src/kit/ids.ts",
        'export const ledgerKeyPayout = (batchId: EntityIdBuilderInput<"SettlementBatchId">, payeeId: EntityIdBuilderInput<"UserId">): LedgerEntryId => asLedgerEntryId(`payout:${batchId}:${payeeId}`);',
        'export const ledgerKeyPayout = (batchId: EntityIdBuilderInput<"SettlementBatchId">, payeeId: EntityIdBuilderInput<"UserId">): LedgerEntryId => asLedgerEntryId(`payout:${batchId}:${payeeId}:${Date.now()}`);',
        "ledger_key_payout_deterministic",
      ],
      [
        "ids.ts non-deterministic ledgerKeyAccrue",
        "packages/cloud/src/kit/ids.ts",
        'export const ledgerKeyAccrue = (pkgId: EntityIdBuilderInput<"PackageId">): LedgerEntryId => asLedgerEntryId(`accrue:${pkgId}`);',
        'export const ledgerKeyAccrue = (pkgId: EntityIdBuilderInput<"PackageId">): LedgerEntryId => asLedgerEntryId(`accrue:${pkgId}:${Date.now()}`);',
        "ledger_key_accrue_and_loss_comp_deterministic",
      ],
      [
        "status.ts allow direct signed -> settled early payout",
        "packages/shared/src/status.ts",
        'signed: ["settled_ready", "returned", "quality_refunded"],',
        'signed: ["settled_ready", "settled", "returned", "quality_refunded"],',
        "package_status_payout_and_settled_terminal",
      ],
      [
        "status.ts allow settled regression",
        "packages/shared/src/status.ts",
        "settled: [], cancelled_full: [],",
        'settled: ["settled_ready"], cancelled_full: [],',
        "package_status_payout_and_settled_terminal",
      ],
      [
        "stateWatch.ts widen PAYOUT_ELIGIBLE with signed",
        "packages/shared/src/stateWatch.ts",
        'PAYOUT_ELIGIBLE: Object.freeze(["settled_ready", "lost_compensated"] as const satisfies readonly OrderPackageStatus[]),',
        'PAYOUT_ELIGIBLE: Object.freeze(["signed", "settled_ready", "lost_compensated"] as const satisfies readonly OrderPackageStatus[]),',
        "payout_eligible_group_restricted",
      ],
      [
        "fulfillment.ts shorten 7-day cooling in confirmPackageSigned",
        "packages/cloud/src/services/fulfillment.ts",
        "const settleEligibleAt = signedAt + 7 * DAY_MS;",
        "const settleEligibleAt = signedAt;",
        "confirm_package_signed_sets_7d_cooling",
      ],
      [
        "fulfillment.ts bypass settleEligibleAt filter in sweepSettleEligiblePackages",
        "packages/cloud/src/services/fulfillment.ts",
        'COLLECTIONS.ORDER_PACKAGES, { status: "signed", settleEligibleAt: { $lte: nowUtcMs } },',
        'COLLECTIONS.ORDER_PACKAGES, { status: "signed" },',
        "sweep_settle_eligible_enforces_7d_cooling_and_accrues_tx",
      ],
      [
        "transition.ts bypass canTransition in transitionStatus",
        "packages/cloud/src/kit/transition.ts",
        "if (!canTransition(spec, from, to)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION,",
        "if (false && !canTransition(spec, from, to)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION,",
        "transition_status_enforces_spec_and_cas",
      ],
      [
        "config.ts drop settlementBatchLock from HARD_EXACT_CATEGORY",
        "packages/cloud/src/kit/config.ts",
        'settlementBatchLock: "lease", dispatchTickLock: "lease",',
        'dispatchTickLock: "lease",',
        "settlement_batch_lock_and_checkpoint_hard_protected",
      ],
      [
        "config.ts drop assertConfigWriteAllowed guard in mergeSystemConfig",
        "packages/cloud/src/kit/config.ts",
        "assertConfigWriteAllowed(cleanKey, updatedBy, opts?.ordinaryOnly);",
        "void cleanKey;",
        "merge_system_config_blocks_protected_settlement_keys",
      ],
      [
        "config.ts weaken assertConfigWriteAllowed disjunction to &&",
        "packages/cloud/src/kit/config.ts",
        "if (ordinaryOnly || policy.hardProtected || !updatedBy || !policy.allowedWriters?.includes(updatedBy))",
        "if (ordinaryOnly && (policy.hardProtected || !updatedBy || !policy.allowedWriters?.includes(updatedBy)))",
        "merge_system_config_blocks_protected_settlement_keys",
      ],
      [
        "routes/admin.ts drop legalEntityId in admin.exportBankPayoutCsv",
        "packages/cloud/src/runtime/routes/admin.ts",
        'await getConfigString(ctx.db, "finance", "legalEntityId", ctx.legalEntityId)',
        "undefined",
        "admin_export_bank_payout_route_wiring",
      ],
      [
        "routes/admin.ts bypass supply.voidSettlementBatch",
        "packages/cloud/src/runtime/routes/admin.ts",
        'supply.voidSettlementBatch(ctx.db, { batchId: asSettlementBatchId(reqS(p, "batchId")), reason: reqS(p, "reason", 500), now })',
        'supply.voidSettlementBatch(ctx.db, { batchId: asSettlementBatchId(reqS(p, "batchId")), reason: "bypass", now })',
        "admin_void_settlement_batch_route_wiring",
      ],
      [
        "routes/admin.ts drop failedWeaverIds in admin.confirmBankPayoutPaid",
        "packages/cloud/src/runtime/routes/admin.ts",
        "const res = await supply.confirmSettlementBatchPaid(ctx.db, batchId, now, failedWeaverIds !== undefined || failReasons !== undefined ? { failedWeaverIds, failReasons } : undefined);",
        "const res = await supply.confirmSettlementBatchPaid(ctx.db, batchId, now);",
        "admin_confirm_bank_payout_paid_route_wiring",
      ],
      [
        "adminConsoleService.ts drop failedWeaverIds from parseConfirmBankPayoutPaidArgs",
        "packages/cloud/src/services/adminConsoleService.ts",
        "return compact({ batchId, failedWeaverIds, failReasons });",
        "return compact({ batchId });",
        "parse_confirm_bank_payout_paid_args_preserves_failed_weavers",
      ],
      [
        "routes/system.ts bypass sweepSettleEligiblePackages in runDailySettle",
        "packages/cloud/src/runtime/routes/system.ts",
        "sweepSettle: () => fulfillment.sweepSettleEligiblePackages(ctx.db, now)",
        "sweepSettle: async () => ({ settledReadyCount: 0, failedCount: 0, failedPackages: [], skippedOpenRefundCount: 0 })",
        "daily_settle_helper_wires_sweep_settle",
      ],
      [
        "routes/system.ts drop mismatches partialFailureReason in cron.dailySettleAndReconcile",
        "packages/cloud/src/runtime/routes/system.ts",
        "r.mismatches.length > 0 ? `reconcile_mismatch:${r.mismatches.length}` :",
        "",
        "cron_daily_settle_route_wires_tracked_job",
      ],
      [
        "systemOpsService.ts skip reconcileAllWeaverAccounts in executeDailySettleAndReconcile",
        "packages/cloud/src/services/systemOpsService.ts",
        "const rec = await reconcileAllWeaverAccounts(db, undefined, { incremental: true, nowUtcMs: now, forceFullScan: opts.forceFullScan });",
        "const rec = { ok: true, reconciledWeavers: 0, mismatches: [] as string[], details: {} };",
        "execute_daily_settle_runs_sweep_and_ledger_reconcile",
      ],
      [
        "worldInvariants.ts drop Law1 balance check",
        "packages/cloud/src/kit/worldInvariants.ts",
        "if (!lineInvalid && (!Number.isSafeInteger(totalDebit) || !Number.isSafeInteger(totalCredit) || totalDebit !== totalCredit || totalDebit <= 0)) {",
        "if (false) {",
        "law1_checks_double_entry_replay_and_active_batch_uniqueness",
      ],
      [
        "inMemoryDb.ts bypass guard in MemoryDocBase.atomicUpdateDoc",
        "packages/cloud/src/kit/inMemoryDb.ts",
        "if (!guard(deepFreeze(structuredClone(existing)))) return { updated: false, doc: structuredClone(existing) };",
        "void guard;",
        "in_memory_db_insert_and_atomic_update_cas",
      ],
    ];
    for (const [label, rel, search, replace, expectedRule] of tier2Mutations) {
      const abs = path.join(tmpRoot, rel);
      const orig = fs.readFileSync(abs, "utf8");
      const mutated = orig.replace(search, replace);
      assert.notEqual(mutated, orig, `Expected target for [${label}]`);
      try {
        fs.writeFileSync(abs, mutated, "utf8");
        const tier2 = checkTier2ShellGuards(tmpRoot);
        assert.equal(tier2.ok, false, `Tier-2 must reject [${label}]`);
        assert.ok(
          tier2.failures.some((f) => f.includes(expectedRule)),
          `Expected failure [${expectedRule}] for [${label}], got ${JSON.stringify(tier2.failures)}`,
        );
      } finally {
        fs.writeFileSync(abs, orig, "utf8");
      }
    }

    const supplyAbs = path.join(tmpRoot, "packages/cloud/src/services/supplyAndPayout.ts");
    const origSupply = fs.readFileSync(supplyAbs, "utf8");
    const rogueAbs = path.join(tmpRoot, "packages/cloud/src/kit/__roguePayoutSidecar.ts");
    try {
      fs.writeFileSync(rogueAbs, "export const rogue = 1;\n", "utf8");
      fs.writeFileSync(supplyAbs, `import { rogue } from "../kit/__roguePayoutSidecar.ts";\nvoid rogue;\n${origSupply}`, "utf8");
      const sidecarErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(sidecarErrs.some((e) => e.includes("__roguePayoutSidecar.ts") && e.includes("unlisted local sidecar")));

      fs.writeFileSync(supplyAbs, `export async function __dyn(p: string) { return import(p); }\n${origSupply}`, "utf8");
      const dynErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(dynErrs.some((e) => e.includes("unresolvable dynamic import")));

      fs.writeFileSync(supplyAbs, `import { x } from "../kit/__nonexistent_payout_dep.ts";\nvoid x;\n${origSupply}`, "utf8");
      const missingErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(missingErrs.some((e) => e.includes("unresolved relative import")));
    } finally {
      fs.writeFileSync(supplyAbs, origSupply, "utf8");
      fs.rmSync(rogueAbs, { force: true });
    }

    const ledgerAbs = path.join(tmpRoot, "packages/cloud/src/kit/ledger.ts");
    const origLedger = fs.readFileSync(ledgerAbs, "utf8");
    try {
      fs.writeFileSync(ledgerAbs, `import { validatePatternJson } from "@wxtz/shared/crochetValidator.ts";\nvoid validatePatternJson;\n${origLedger}`, "utf8");
      const subpathErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(subpathErrs.some((e) => e.includes("crochetValidator.ts") && e.includes("unlisted local sidecar")));
    } finally {
      fs.writeFileSync(ledgerAbs, origLedger, "utf8");
    }

    const skillAbs = path.join(tmpRoot, SKILL_REL);
    const origSkill = fs.readFileSync(skillAbs, "utf8");
    try {
      fs.writeFileSync(skillAbs, origSkill.replace("`packages/cloud/src/services/fulfillment.ts`", "`packages/cloud/src/services/redacted.ts`"), "utf8");
      const parityErrs = checkSkillSyncParity(tmpRoot, SYNC_COMMIT, { skipGit: true });
      assert.ok(parityErrs.some((e) => e.includes("TIER2_SHELL_GUARDS") && e.includes("packages/cloud/src/services/fulfillment.ts")));
    } finally {
      fs.writeFileSync(skillAbs, origSkill, "utf8");
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const stale = evaluatePayoutSettlementDrift({ rootDir: ROOT, syncCommit: "ef4e1fa", skipSany: true });
  assert.equal(stale.ok, false);
  assert.equal(stale.coveredHashMatched, true);
  assert.ok(stale.staleSyncCommits.length > 0);
});

test("PayoutSettlement drift, SKILL parity, config check, and cfgOnly/driftOnly runners pass", () => {
  assert.deepEqual(checkSkillSyncParity(ROOT, SYNC_COMMIT), []);
  const validation = validatePayoutSettlementConfigs(ROOT);
  assert.equal(validation.ok, true, validation.errors.join("\n"));
  assert.equal(validation.mainInvariants.length, 5);
  assert.equal(validation.mutantFiles.length, 5);

  const drift = evaluatePayoutSettlementDrift({ rootDir: ROOT });
  assert.equal(drift.ok, true, JSON.stringify({ covered: drift.coveredHashMismatch, stale: drift.staleSyncMismatch, skill: drift.skillMismatches, cfg: drift.cfgValidation.errors, sany: drift.sany.errors, git: drift.gitError }));
  assert.equal(drift.coveredHashMatched, true);
  assert.equal(drift.staleSyncCommits.length, 0);
  assert.equal(drift.sany.ok, true);

  assert.equal(runPayoutSettlementCheck({ cfgOnly: true, silent: true }).ok, true);
  assert.equal(runPayoutSettlementCheck({ driftOnly: true, silent: true }).ok, true);
});

test("PayoutSettlement config, SKILL parity, and hash checks fail closed on negative inputs", () => {
  const tmp = makeTempModelCopy();
  try {
    const cfgPath = path.join(tmp, MODEL_DIR, "PayoutSettlement.cfg");
    const origCfg = fs.readFileSync(cfgPath, "utf8");
    fs.writeFileSync(cfgPath, origCfg.replace("INVARIANT DoubleEntryLedgerBalanced\n", ""));
    const missingInv = validatePayoutSettlementConfigs(tmp);
    assert.equal(missingInv.ok, false);
    assert.match(missingInv.errors.join("\n"), /DoubleEntryLedgerBalanced/);

    fs.writeFileSync(cfgPath, origCfg);
    const mutantCfg = path.join(tmp, MODEL_DIR, "mutants/no_balanced_bounce_ledger.cfg");
    fs.writeFileSync(mutantCfg, "SPECIFICATION Spec\nINVARIANT TypeOK\n");
    const badMutantInv = validatePayoutSettlementConfigs(tmp);
    assert.equal(badMutantInv.ok, false);
    assert.match(badMutantInv.errors.join("\n"), /DoubleEntryLedgerBalanced/);

    fs.copyFileSync(path.join(ROOT, MODEL_DIR, "mutants/no_balanced_bounce_ledger.cfg"), mutantCfg);
    const mutantTla = path.join(tmp, MODEL_DIR, "mutants/no_void_payout_guard.tla");
    fs.writeFileSync(mutantTla, "---- MODULE no_void_payout_guard ----\nEXTENDS PayoutSettlement\n");
    const missingDelim = validatePayoutSettlementConfigs(tmp);
    assert.equal(missingDelim.ok, false);
    assert.match(missingDelim.errors.join("\n"), /closing ====/);

    fs.rmSync(mutantCfg);
    const missingMutant = validatePayoutSettlementConfigs(tmp);
    assert.equal(missingMutant.ok, false);
    assert.match(missingMutant.errors.join("\n"), /no_balanced_bounce_ledger\.cfg/);

    const skillPath = path.join(tmp, SKILL_REL);
    const origSkill = fs.readFileSync(skillPath, "utf8");
    fs.writeFileSync(skillPath, origSkill.replace(SYNC_COMMIT, "deadbeef"));
    assert.match(checkSkillSyncParity(tmp, SYNC_COMMIT, { skipGit: true }).join("\n"), /SYNC_COMMIT mismatch/);

    fs.writeFileSync(skillPath, origSkill.replace(SYNC_COVERED_SHA256, "1".repeat(64)));
    assert.match(checkSkillSyncParity(tmp, SYNC_COMMIT, { skipGit: true }).join("\n"), /SYNC_COVERED_SHA256 mismatch/);

    fs.writeFileSync(skillPath, origSkill);
    assert.match(checkSkillSyncParity(tmp, SYNC_COMMIT, { skipGit: true, syncCoveredSha256: "bad" }).join("\n"), /refusing fail-open/);

    fs.writeFileSync(skillPath, origSkill.replace("`packages/cloud/src/kit/ledger.ts`", "`removed`"));
    assert.match(checkSkillSyncParity(tmp, SYNC_COMMIT, { skipGit: true }).join("\n"), /ledger\.ts/);

    const tampered = path.join(tmp, MODEL_DIR, "PayoutSettlement.tla");
    fs.appendFileSync(tampered, "\n\\* drift\n");
    const driftBadHash = evaluatePayoutSettlementDrift({ rootDir: tmp, skipGit: true, skipSany: true });
    assert.equal(driftBadHash.ok, false);
    assert.match(driftBadHash.coveredHashMismatch ?? "", /SHA-256 mismatch/);
    assert.notEqual(computeCoveredFilesHash(tmp, [`${MODEL_DIR}/PayoutSettlement.tla`]), computeCoveredFilesHash(ROOT, [`${MODEL_DIR}/PayoutSettlement.tla`]));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("readInvariantsFromCfg strips comments and handles both INVARIANT and INVARIANTS blocks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-cfg-parse-"));
  try {
    const cfg = path.join(dir, "sample.cfg");
    fs.writeFileSync(cfg, [
      "\\* INVARIANT IgnoredLine",
      "(* INVARIANT IgnoredBlock *)",
      "INVARIANT TypeOK",
      "INVARIANTS",
      "  DoubleEntryLedgerBalanced",
      "  NoDuplicatePayoutPerPackage",
      "CHECK_DEADLOCK TRUE",
    ].join("\n"));
    assert.deepEqual(readInvariantsFromCfg(cfg), ["TypeOK", "DoubleEntryLedgerBalanced", "NoDuplicatePayoutPerPackage"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PayoutSettlement view.mjs strictly follows /statechart contract, covers 100%, and matches statechart.mmd", async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, VIEW_REL)).href);
  assert.deepEqual(Object.keys(mod).sort(), ALLOWED_VIEW_EXPORTS);
  assert.equal(typeof mod.title, "string");
  assert.ok(mod.title.length > 0);
  for (const [grp, color] of Object.entries(mod.colors)) assert.ok(ALLOWED_COLORS.has(color), `Invalid color "${color}" for "${grp}"`);

  const checkRes = spawnSync(process.execPath, [path.join(ROOT, VIEW_REL), "--check"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(checkRes.status, 0, checkRes.stderr || checkRes.stdout);

  const report = JSON.parse(execFileSync(process.execPath, [path.join(ROOT, VIEW_REL), "--dump-json"], { cwd: ROOT, encoding: "utf8" }));
  const tlaSrc = fs.readFileSync(path.join(ROOT, MODEL_DIR, "PayoutSettlement.tla"), "utf8");
  const cfgSrc = fs.readFileSync(path.join(ROOT, MODEL_DIR, "PayoutSettlement.cfg"), "utf8");
  const mmdDisk = fs.readFileSync(path.join(ROOT, MODEL_DIR, "statechart.mmd"), "utf8");

  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.equal(mmdDisk, report.mermaid);
  assert.deepEqual(report.invariants, readInvariantsFromCfg(path.join(ROOT, MODEL_DIR, "PayoutSettlement.cfg")));
  assert.deepEqual(report.actions, parseNextActions(tlaSrc));
  assert.deepEqual(report.enumStates, parseTypeOkEnums(tlaSrc));
  assert.equal(parseNextActions(tlaSrc).length, 9);
  assert.equal(readInvariantsFromCfg(path.join(ROOT, MODEL_DIR, "PayoutSettlement.cfg")).length, 5);
  assert.ok(cfgSrc.includes("SPECIFICATION Spec"));

  validateMermaidStructure(mmdDisk);
  const allTexts = [
    report.title,
    ...Object.keys(report.colors),
    ...Object.values(report.invariantLabels).flatMap((x) => [x.label, x.summary]),
    ...Object.values(report.actionLabels),
    ...Object.values(report.enumStateLabels).flatMap((m) => Object.values(m)),
    mmdDisk,
  ];
  for (const text of allTexts) {
    for (const word of FORBIDDEN_BUZZWORDS) assert.ok(!text.includes(word), `Forbidden buzzword "${word}" in: ${text}`);
  }
});

test("PayoutSettlement view.mjs anti-omission checks fail closed and runtime labels separate bug states", async () => {
  const tmp = makeTempModelCopy();
  const spec = path.join(tmp, MODEL_DIR, "PayoutSettlement.tla");
  const cfg = path.join(tmp, MODEL_DIR, "PayoutSettlement.cfg");
  const out = path.join(tmp, MODEL_DIR, "statechart.mmd");
  try {
    fs.appendFileSync(cfg, "\nINVARIANT ExtraUnmappedInvariant\n");
    const invRes = spawnSync(process.execPath, [path.join(ROOT, VIEW_REL), "--check", "--spec", spec, "--cfg", cfg, "--out", out], { cwd: ROOT, encoding: "utf8" });
    assert.notEqual(invRes.status, 0);
    assert.match(invRes.stderr, /ExtraUnmappedInvariant/);

    fs.copyFileSync(path.join(ROOT, MODEL_DIR, "PayoutSettlement.cfg"), cfg);
    const tlaSrc = fs.readFileSync(spec, "utf8");
    fs.writeFileSync(spec, tlaSrc.replace("\\/ Done", "\\/ Done\n  \\/ ExtraUnmappedAction"));
    const actRes = spawnSync(process.execPath, [path.join(ROOT, VIEW_REL), "--check", "--spec", spec, "--cfg", cfg, "--out", out], { cwd: ROOT, encoding: "utf8" });
    assert.notEqual(actRes.status, 0);
    assert.match(actRes.stderr, /ExtraUnmappedAction/);

    fs.writeFileSync(
      spec,
      tlaSrc.replace(
        'batchStatus \\in {"none", "exported", "confirming", "paid", "voided"}',
        'batchStatus \\in {"none", "exported", "confirming", "paid", "voided", "extra_batch_state"}',
      ),
    );
    const enumRes = spawnSync(process.execPath, [path.join(ROOT, VIEW_REL), "--check", "--spec", spec, "--cfg", cfg, "--out", out], { cwd: ROOT, encoding: "utf8" });
    assert.notEqual(enumRes.status, 0);
    assert.match(enumRes.stderr, /extra_batch_state/);

    fs.copyFileSync(path.join(ROOT, MODEL_DIR, "PayoutSettlement.tla"), spec);
    fs.writeFileSync(out, `${fs.readFileSync(out, "utf8")}\n`);
    const driftRes = spawnSync(process.execPath, [path.join(ROOT, VIEW_REL), "--check", "--spec", spec, "--cfg", cfg, "--out", out], { cwd: ROOT, encoding: "utf8" });
    assert.notEqual(driftRes.status, 0);
    assert.match(driftRes.stderr, /不一致/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const mod = await import(pathToFileURL(path.join(ROOT, VIEW_REL)).href);
  const base = {
    now: 0, nextBatchNum: 1, activeBatch: "none", lockOwner: "none", batchStatus: "none", voidedBatches: [],
    confirmingAt: -1, leaseOwner: "none", leaseOwnerEpoch: 0, leaseEpoch: 0, leaseExpiresAt: -1,
    itemStatus: { w1: "absent", w2: "absent" }, pkgStatus: { w1: "settled_ready", w2: "settled_ready" },
    pkgSettledBatch: { w1: "none", w2: "none" }, payableBal: { w1: 2, w2: 1 }, payoutLedger: {},
    payoutPostCount: { w1: 0, w2: 0 }, payoutDebit: { w1: 0, w2: 0 }, payoutBankCredit: 0,
    ledgerDebitTotal: 3, ledgerCreditTotal: 3, staleLeaseViolation: false,
  };
  assert.deepEqual(mod.state(base), { 结款批次: "尚未生成批次", 复式账本: "两位织女待付" });
  assert.equal(mod.group(base), "未建批");
  assert.equal(mod.group({ ...base, batchStatus: "confirming", staleLeaseViolation: true }), "风险拦截");
  assert.equal(mod.group({ ...base, ledgerDebitTotal: 5, ledgerCreditTotal: 3 }), "风险拦截");
  assert.equal(mod.group({ ...base, payoutPostCount: { w1: 2, w2: 0 } }), "风险拦截");
  assert.equal(mod.group({ ...base, activeBatch: "b1", batchStatus: "paid", itemStatus: { w1: "failed", w2: "paid" }, pkgStatus: { w1: "settled", w2: "settled" } }), "风险拦截");
  assert.throws(() => mod.step("NoSuchAction", base, base), /未映射/);
});

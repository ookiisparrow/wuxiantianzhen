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
  collectEffectiveCronLeaseCoveredFiles,
  computeCoveredFilesHash,
  evaluateCronLeaseWatchdogDrift,
  runCronLeaseWatchdogCheck,
  validateCronLeaseWatchdogConfigs,
} from "../../formal/check-cron-lease-watchdog.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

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

function parseInvariants(cfgSrc) {
  const out = [];
  for (const line of stripTlaComments(cfgSrc).split(/\r?\n/)) {
    const m = line.match(/^\s*INVARIANT\s+(.+)$/);
    if (!m) continue;
    for (const tok of m[1].trim().split(/\s+/)) {
      if (tok) out.push(tok);
    }
  }
  return [...new Set(out)];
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
    if (ex) {
      out.push(ex[1]);
      continue;
    }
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
  assert.equal((mermaidText.match(/\{/g) ?? []).length, (mermaidText.match(/\}/g) ?? []).length);

  const declaredIds = new Set();
  const edges = [];
  for (const raw of mermaidText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line === "---" || line.startsWith("title:") || line === "stateDiagram-v2") continue;
    if (line === "}" || line === "--" || line.startsWith("direction ")) continue;
    if (line.startsWith("classDef ") || line.startsWith("class ")) continue;
    const stateMatch = line.match(/^state\s+"([^"]*)"\s+as\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\{)?$/);
    if (stateMatch) {
      declaredIds.add(stateMatch[2]);
      continue;
    }
    const edgeMatch = line.match(/^(\[\*\]|[A-Za-z_][A-Za-z0-9_]*)\s+-->\s+([A-Za-z_][A-Za-z0-9_]*)(?::\s+(.+))?$/);
    if (edgeMatch) {
      edges.push({ from: edgeMatch[1], to: edgeMatch[2], label: edgeMatch[3] ?? "" });
      continue;
    }
    assert.fail(`Unexpected Mermaid line: ${line}`);
  }
  assert.ok(declaredIds.size > 0);
  assert.ok(edges.length > 0);
  for (const edge of edges) {
    if (edge.from !== "[*]") assert.ok(declaredIds.has(edge.from), `Undeclared source: ${edge.from}`);
    assert.ok(declaredIds.has(edge.to), `Undeclared target: ${edge.to}`);
  }
}

function makeTempMutatedModel() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-cron-formal-test-"));
  const spec = path.join(dir, "CronLeaseWatchdog.tla");
  const cfg = path.join(dir, "CronLeaseWatchdog.cfg");
  const out = path.join(dir, "statechart.mmd");
  fs.copyFileSync(path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.tla"), spec);
  fs.copyFileSync(path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.cfg"), cfg);
  fs.copyFileSync(path.join(ROOT, "formal/cron-lease-watchdog/statechart.mmd"), out);
  return { dir, spec, cfg, out };
}

test("CronLeaseWatchdog configs, mutant registration, and SKILL parity pass", () => {
  const validation = validateCronLeaseWatchdogConfigs(ROOT);
  assert.equal(validation.ok, true, validation.errors.join("; "));
  assert.deepEqual(validation.mainInvariants, [...REQUIRED_MAIN_INVARIANTS]);
  assert.ok(Object.keys(MUTANT_EXPECTATIONS).length >= 3);
  assert.equal(validation.mutantFiles.length, Object.keys(MUTANT_EXPECTATIONS).length);

  const skillErrors = checkSkillSyncParity(ROOT, SYNC_COMMIT, {
    syncCoveredSha256: SYNC_COVERED_SHA256,
    coveredFiles: COVERED_FILES,
  });
  assert.deepEqual(skillErrors, []);

  const drift = evaluateCronLeaseWatchdogDrift({ rootDir: ROOT, skipSany: true });
  assert.equal(drift.ok, true, JSON.stringify({
    coveredHashMismatch: drift.coveredHashMismatch,
    staleSyncMismatch: drift.staleSyncMismatch,
    sidecarMismatches: drift.sidecarMismatches,
    tier2Failures: drift.tier2Failures,
    skillMismatches: drift.skillMismatches,
    cfgErrors: drift.cfgValidation.errors,
    gitError: drift.gitError,
  }));
  assert.equal(drift.effectiveCoveredFiles.length, 9);
  assert.equal(drift.tier2CheckedFiles.length, TIER2_SHELL_GUARDS.length);
  assert.ok(TIER1_ALLOWED_SUPPORT_IMPORTS.size >= 14);
  for (const dropped of [
    "packages/cloud/src/services/buyerMall.ts",
    "packages/cloud/src/services/fulfillment.ts",
    "packages/cloud/src/services/dispatch.ts",
    "packages/cloud/src/runtime/routes/system.ts",
    "packages/cloud/src/kit/resilience.ts",
    "packages/shared/src/crochetValidator.ts",
  ]) {
    assert.equal(
      drift.effectiveCoveredFiles.includes(dropped),
      false,
      `Expected ${dropped} to be excluded from non-transitive Tier-1 hash`,
    );
  }
});

function createTempCronRepoCopy() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-cron-dual-tier-"));
  for (const relDir of [
    "packages/cloud/src",
    "packages/shared/src",
    "formal/cron-lease-watchdog",
    ".agents/skills/verify-cron-lease-watchdog-formal",
  ]) {
    fs.cpSync(path.join(ROOT, relDir), path.join(tmpRoot, relDir), {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}__tests__`) && !src.includes(`${path.sep}__repro__`),
    });
  }
  return tmpRoot;
}

test("CronLeaseWatchdog dual-tier guards: zero false drift on benign/peripheral edits and fail-closed on Tier-1, sidecar, and Tier-2 mutations", () => {
  const tmpRoot = createTempCronRepoCopy();
  try {
    const baseHash = computeCoveredFilesHash(tmpRoot);
    const baseDrift = evaluateCronLeaseWatchdogDrift({ rootDir: tmpRoot, skipGit: true, skipSany: true });
    assert.equal(baseDrift.ok, true, JSON.stringify(baseDrift));

    const benignTargets = [
      ...TIER2_SHELL_GUARDS.map((g) => g.file),
      "packages/cloud/src/services/buyerMall.ts",
      "packages/cloud/src/services/fulfillment.ts",
      "packages/cloud/src/kit/alerts.ts",
    ];
    for (const rel of benignTargets) {
      const abs = path.join(tmpRoot, rel);
      const orig = fs.readFileSync(abs, "utf8");
      try {
        fs.writeFileSync(abs, `${orig}\n// benign unrelated edit\nexport const __cronBenignProbe = 1;\n`, "utf8");
        assert.equal(computeCoveredFilesHash(tmpRoot), baseHash);
        const benignDrift = evaluateCronLeaseWatchdogDrift({ rootDir: tmpRoot, skipGit: true, skipSany: true });
        assert.equal(benignDrift.ok, true, `Benign edit in ${rel} must produce 0 false drift`);
      } finally {
        fs.writeFileSync(abs, orig, "utf8");
      }
    }

    const tier1Mutations = [
      [
        "systemOpsService.ts stale lease wrong release (drop holderId fence)",
        "packages/cloud/src/services/systemOpsService.ts",
        "      holderId: leaseId,\n      nowUtcMs: now,",
        '      holderId: "forged",\n      nowUtcMs: now,',
      ],
      [
        "systemOpsService.ts watchdog overlaps active unexpired lease",
        "packages/cloud/src/services/systemOpsService.ts",
        'if (docPk === spec.periodKey && docSt === "running" && (runExp === undefined || runExp > now)) continue;',
        "void runExp;",
      ],
      [
        "wxCloudAdapter.ts CAS guard bypass in atomicUpdateRaw",
        "packages/cloud/src/runtime/wxCloudAdapter.ts",
        "if (!guard(frozenCurrent)) return { updated: false, doc: structuredClone(current) };",
        "void guard(frozenCurrent);",
      ],
    ];
    for (const [label, rel, search, replace] of tier1Mutations) {
      const abs = path.join(tmpRoot, rel);
      const orig = fs.readFileSync(abs, "utf8");
      const mutated = orig.replace(search, replace);
      assert.notEqual(mutated, orig, `Expected target for [${label}]`);
      try {
        fs.writeFileSync(abs, mutated, "utf8");
        const drift = evaluateCronLeaseWatchdogDrift({ rootDir: tmpRoot, skipGit: true, skipSany: true });
        assert.equal(drift.ok, false, `Tier-1 must reject [${label}]`);
        assert.match(drift.coveredHashMismatch ?? "", /SHA-256 mismatch/);
      } finally {
        fs.writeFileSync(abs, orig, "utf8");
      }
    }

    const tier2Mutations = [
      [
        "dispatch.ts TTL changed from 180_000",
        "packages/cloud/src/services/dispatch.ts",
        "const DISPATCH_TICK_LOCK_TTL_MS = 180_000;",
        "const DISPATCH_TICK_LOCK_TTL_MS = 60_000;",
        "dispatch_tick_lock_ttl_3min",
      ],
      [
        "dispatch.ts acquireDispatchTickLock drops TTL argument",
        "packages/cloud/src/services/dispatch.ts",
        "ttlMs: DISPATCH_TICK_LOCK_TTL_MS,",
        "ttlMs: 60_000,",
        "acquire_dispatch_tick_lock_cas_and_ttl_reclaim",
      ],
      [
        "dispatch.ts releaseDispatchTickLock skips clearing holderId/expiresAt",
        "packages/cloud/src/services/dispatch.ts",
        'holderId: "", expiresAt: 0, value: { holderId: "", expiresAt: 0 }',
        'holderId, expiresAt: now + 1000, value: { holderId, expiresAt: now + 1000 }',
        "release_dispatch_tick_lock_fenced_by_holder",
      ],
      [
        "db.ts isLeaseExpiredOrFree polarity flip",
        "packages/cloud/src/kit/db.ts",
        "readLeaseExpiry(doc, fallbackTtlMs) <= now;",
        "readLeaseExpiry(doc, fallbackTtlMs) > now;",
        "config_lease_sole_entry_cas_ttl_and_holder_fence",
      ],
      [
        "db.ts releaseConfigLease drops holderId fence",
        "packages/cloud/src/kit/db.ts",
        "(cur) => readLeaseHolder(cur) === holderId,",
        "() => true,",
        "config_lease_sole_entry_cas_ttl_and_holder_fence",
      ],
      [
        "inMemoryDb.ts MemoryDocBase.putDoc drops assertConfigLeaseWriteAllowed",
        "packages/cloud/src/kit/inMemoryDb.ts",
        "    assertSafeDocId(doc._id, col);\n    assertConfigLeaseWriteAllowed(col, doc._id);\n    this.ops.write(col, doc._id, cloneAndStripUndefined(doc));",
        "    assertSafeDocId(doc._id, col);\n    this.ops.write(col, doc._id, cloneAndStripUndefined(doc));",
        "in_memory_db_atomic_update_and_insert_cas_semantics",
      ],
      [
        "dispatch.ts skip releaseDispatchTickLock in finally",
        "packages/cloud/src/services/dispatch.ts",
        "await releaseDispatchTickLock(db, lockHolderId, now);",
        "void lockHolderId;",
        "dispatch_pool_tick_acquires_lock_and_releases_in_finally",
      ],
      [
        "routes/system.ts drop assertCronCaller",
        "packages/cloud/src/runtime/routes/system.ts",
        "await assertCronCaller(rc.ctx, rc.now);",
        "void rc.now;",
        "cron_route_enforces_assert_cron_caller",
      ],
      [
        "routes/system.ts bypass runDispatchTickCron",
        "packages/cloud/src/runtime/routes/system.ts",
        "systemOps.runDispatchTickCron(ctx.db, { now, maxWaitingPerTick: optionalBoundedInt(p.maxWaitingPerTick, \"maxWaitingPerTick\", 1, 500), notifyPort: ctx.ports.notify, dispatchTick: (params) => dispatch.dispatchPoolTick(ctx.db, params) })",
        "dispatch.dispatchPoolTick(ctx.db, { nowUtcMs: now })",
        "cron_dispatch_tick_wired_via_run_dispatch_tick_cron",
      ],
      [
        "routes/system.ts drop envStage from fiveMinuteWatchdog",
        "packages/cloud/src/runtime/routes/system.ts",
        "now, requestId, envStage: ctx.envStage,",
        "now, requestId, envStage: undefined,",
        "cron_five_minute_watchdog_wired_with_dispatch_tick_catchup",
      ],
      [
        "resilience.ts lower FIVE_MINUTE_WATCHDOG_STALE_MS",
        "packages/cloud/src/kit/resilience.ts",
        "export const FIVE_MINUTE_WATCHDOG_STALE_MS = 20 * MINUTE_MS;",
        "export const FIVE_MINUTE_WATCHDOG_STALE_MS = 120 * MINUTE_MS;",
        "cron_health_stale_thresholds_preserved",
      ],
      [
        "resilience.ts remove failCount >= 3 red escalation",
        "packages/cloud/src/kit/resilience.ts",
        'escalateCloudCrons(failCount >= 3 ? "red" : "yellow", `整点派单定时任务失败（连续第 ${failCount} 次）：${cronDispatchInfo.lastError || "未知错误"}`);',
        'escalateCloudCrons("yellow", `整点派单定时任务失败（连续第 ${failCount} 次）：${cronDispatchInfo.lastError || "未知错误"}`);',
        "health_check_reads_cron_lease_docs_and_escalates_stale_or_failed",
      ],
      [
        "config.ts drop dispatchTickLock from HARD_EXACT_CATEGORY",
        "packages/cloud/src/kit/config.ts",
        'settlementBatchLock: "lease", dispatchTickLock: "lease",',
        'settlementBatchLock: "lease",',
        "dispatch_tick_lock_hard_protected",
      ],
      [
        "config.ts drop assertConfigWriteAllowed guard in mergeSystemConfig",
        "packages/cloud/src/kit/config.ts",
        "assertConfigWriteAllowed(cleanKey, updatedBy, opts?.ordinaryOnly);",
        "void cleanKey;",
        "merge_system_config_blocks_non_cron_lease_and_alert_writes",
      ],
      [
        "config.ts weaken assertConfigWriteAllowed disjunction to &&",
        "packages/cloud/src/kit/config.ts",
        "if (ordinaryOnly || policy.hardProtected || !updatedBy || !policy.allowedWriters?.includes(updatedBy))",
        "if (ordinaryOnly && (policy.hardProtected || !updatedBy || !policy.allowedWriters?.includes(updatedBy)))",
        "merge_system_config_blocks_non_cron_lease_and_alert_writes",
      ],
      [
        "inMemoryDb.ts bypass guard in MemoryDocBase.atomicUpdateDoc",
        "packages/cloud/src/kit/inMemoryDb.ts",
        "if (!guard(deepFreeze(structuredClone(existing)))) return { updated: false, doc: structuredClone(existing) };",
        "void guard;",
        "in_memory_db_atomic_update_and_insert_cas_semantics",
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

    const sysOpsAbs = path.join(tmpRoot, "packages/cloud/src/services/systemOpsService.ts");
    const origSysOps = fs.readFileSync(sysOpsAbs, "utf8");
    const rogueAbs = path.join(tmpRoot, "packages/cloud/src/kit/__rogueCronSidecar.ts");
    try {
      fs.writeFileSync(rogueAbs, "export const rogue = 1;\n", "utf8");
      fs.writeFileSync(sysOpsAbs, `import { rogue } from "../kit/__rogueCronSidecar.ts";\nvoid rogue;\n${origSysOps}`, "utf8");
      const sidecarErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(sidecarErrs.some((e) => e.includes("__rogueCronSidecar.ts") && e.includes("unlisted local sidecar")));

      fs.writeFileSync(sysOpsAbs, `export async function __dyn(p: string) { return import(p); }\n${origSysOps}`, "utf8");
      const dynErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(dynErrs.some((e) => e.includes("unresolvable dynamic import")));

      fs.writeFileSync(sysOpsAbs, `import { x } from "../kit/__nonexistent_cron_dep.ts";\nvoid x;\n${origSysOps}`, "utf8");
      const missingErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(missingErrs.some((e) => e.includes("unresolved relative import")));
    } finally {
      fs.writeFileSync(sysOpsAbs, origSysOps, "utf8");
      fs.rmSync(rogueAbs, { force: true });
    }

    const wxAbs = path.join(tmpRoot, "packages/cloud/src/runtime/wxCloudAdapter.ts");
    const origWx = fs.readFileSync(wxAbs, "utf8");
    try {
      fs.writeFileSync(wxAbs, `import { validatePatternJson } from "@wxtz/shared/crochetValidator.ts";\nvoid validatePatternJson;\n${origWx}`, "utf8");
      const subpathErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(subpathErrs.some((e) => e.includes("crochetValidator.ts") && e.includes("unlisted local sidecar")));

      fs.writeFileSync(wxAbs, `import { validateCrochetPattern } from "@wxtz/shared";\nvoid validateCrochetPattern;\n${origWx}`, "utf8");
      const bareErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(bareErrs.some((e) => e.includes("crochetValidator.ts") && e.includes('via bare "@wxtz/shared"')));
    } finally {
      fs.writeFileSync(wxAbs, origWx, "utf8");
    }

    const skillAbs = path.join(tmpRoot, ".agents/skills/verify-cron-lease-watchdog-formal/SKILL.md");
    const origSkill = fs.readFileSync(skillAbs, "utf8");
    try {
      fs.writeFileSync(skillAbs, origSkill.replace("`packages/cloud/src/kit/config.ts`", "`packages/cloud/src/kit/redacted.ts`"), "utf8");
      const parityErrs = checkSkillSyncParity(tmpRoot, SYNC_COMMIT, { skipGit: true });
      assert.ok(parityErrs.some((e) => e.includes("TIER2_SHELL_GUARDS") && e.includes("packages/cloud/src/kit/config.ts")));
    } finally {
      fs.writeFileSync(skillAbs, origSkill, "utf8");
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  assert.equal(collectEffectiveCronLeaseCoveredFiles(ROOT).length, 9);
  const stale = evaluateCronLeaseWatchdogDrift({ rootDir: ROOT, syncCommit: "ef4e1fa", skipSany: true });
  assert.equal(stale.ok, false);
  assert.equal(stale.coveredHashMatched, true);
  assert.ok(stale.staleSyncCommits.length > 0);
});

test("CronLeaseWatchdog drift and config validators fail closed on tampering", () => {
  const badHashDrift = evaluateCronLeaseWatchdogDrift({
    rootDir: ROOT,
    skipSany: true,
    syncCoveredSha256: "f".repeat(64),
  });
  assert.equal(badHashDrift.ok, false);
  assert.match(badHashDrift.coveredHashMismatch ?? "", /SHA-256 mismatch/);
  assert.ok(badHashDrift.skillMismatches.some((e) => e.includes("SYNC_COVERED_SHA256 mismatch")));

  const badSkillCommit = checkSkillSyncParity(ROOT, "0000000", {
    skipGit: true,
    syncCoveredSha256: SYNC_COVERED_SHA256,
    coveredFiles: COVERED_FILES,
  });
  assert.ok(badSkillCommit.some((e) => e.includes("SYNC_COMMIT mismatch")));

  const badCovered = checkSkillSyncParity(ROOT, SYNC_COMMIT, {
    skipGit: true,
    syncCoveredSha256: SYNC_COVERED_SHA256,
    coveredFiles: [...COVERED_FILES, "packages/cloud/src/missing_uncovered_sentinel.ts"],
  });
  assert.ok(badCovered.some((e) => e.includes("missing_uncovered_sentinel.ts")));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-cron-cfg-neg-"));
  try {
    const modelDir = path.join(tmpRoot, "formal/cron-lease-watchdog");
    const mutantsDir = path.join(modelDir, "mutants");
    fs.mkdirSync(mutantsDir, { recursive: true });
    fs.copyFileSync(
      path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.tla"),
      path.join(modelDir, "CronLeaseWatchdog.tla"),
    );
    fs.writeFileSync(path.join(modelDir, "CronLeaseWatchdog.cfg"), "SPECIFICATION Spec\n");
    const cfgRes = validateCronLeaseWatchdogConfigs(tmpRoot);
    assert.equal(cfgRes.ok, false);
    assert.ok(cfgRes.errors.some((e) => e.includes("0 invariants")));
    assert.ok(cfgRes.errors.some((e) => e.includes("no_cas_acquire.cfg")));

    const cfgOnlyFail = runCronLeaseWatchdogCheck({ rootDir: tmpRoot, cfgOnly: true, silent: true });
    assert.equal(cfgOnlyFail.ok, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("CronLeaseWatchdog view.mjs matches statechart.mmd with 100% coverage and zero buzzwords", async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, "formal/cron-lease-watchdog/view.mjs")).href);
  assert.deepEqual(Object.keys(mod).sort(), ALLOWED_VIEW_EXPORTS);
  for (const [grp, color] of Object.entries(mod.colors)) {
    assert.ok(ALLOWED_COLORS.has(color), `Invalid color "${color}" for group "${grp}"`);
  }

  const checkRes = spawnSync(process.execPath, [path.join(ROOT, "formal/cron-lease-watchdog/view.mjs"), "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(checkRes.status, 0, checkRes.stderr || checkRes.stdout);

  const report = JSON.parse(
    execFileSync(process.execPath, [path.join(ROOT, "formal/cron-lease-watchdog/view.mjs"), "--dump-json"], {
      cwd: ROOT,
      encoding: "utf8",
    }),
  );
  const tlaSrc = fs.readFileSync(path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.tla"), "utf8");
  const cfgSrc = fs.readFileSync(path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.cfg"), "utf8");
  const mmdDisk = fs.readFileSync(path.join(ROOT, "formal/cron-lease-watchdog/statechart.mmd"), "utf8");

  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.equal(mmdDisk, report.mermaid);
  assert.deepEqual(report.invariants, parseInvariants(cfgSrc));
  assert.deepEqual(report.actions, parseNextActions(tlaSrc));
  assert.deepEqual(report.enumStates, parseTypeOkEnums(tlaSrc));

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
    for (const word of FORBIDDEN_BUZZWORDS) {
      assert.ok(!text.includes(word), `Forbidden buzzword "${word}" in: ${text}`);
    }
  }
});

test("CronLeaseWatchdog view.mjs anti-omission checks and runtime helpers fail closed", async () => {
  const tmp = makeTempMutatedModel();
  try {
    const viewScript = path.join(ROOT, "formal/cron-lease-watchdog/view.mjs");
    fs.appendFileSync(tmp.cfg, "\nINVARIANT ExtraUnmappedInvariant\n");
    const invRes = spawnSync(process.execPath, [viewScript, "--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.notEqual(invRes.status, 0);
    assert.match(invRes.stderr, /ExtraUnmappedInvariant/);

    fs.copyFileSync(path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.cfg"), tmp.cfg);
    const tlaSrc = fs.readFileSync(tmp.spec, "utf8");
    fs.writeFileSync(tmp.spec, tlaSrc.replace("\\/ Done", "\\/ Done\n  \\/ ExtraUnmappedAction"));
    const actRes = spawnSync(process.execPath, [viewScript, "--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.notEqual(actRes.status, 0);
    assert.match(actRes.stderr, /ExtraUnmappedAction/);

    fs.writeFileSync(
      tmp.spec,
      tlaSrc.replace(
        'leaseStatus \\in {"none", "running", "succeeded", "failed"}',
        'leaseStatus \\in {"none", "running", "succeeded", "failed", "corrupt"}',
      ),
    );
    const enumRes = spawnSync(process.execPath, [viewScript, "--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.notEqual(enumRes.status, 0);
    assert.match(enumRes.stderr, /leaseStatus\.corrupt/);

    fs.copyFileSync(path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.tla"), tmp.spec);
    fs.writeFileSync(tmp.out, `${fs.readFileSync(tmp.out, "utf8")}\n`);
    const driftRes = spawnSync(process.execPath, [viewScript, "--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.notEqual(driftRes.status, 0);
    assert.match(driftRes.stderr, /不一致/);
  } finally {
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  }

  const mod = await import(pathToFileURL(path.join(ROOT, "formal/cron-lease-watchdog/view.mjs")).href);
  const base = {
    clock: 3,
    tokSeq: 1,
    leaseExists: true,
    leaseStatus: "running",
    leaseHolder: "tok1",
    leaseExp: 6,
    consecFails: 0,
    failedAt: -1,
    lastOkAt: -1,
    pc: { w1: "critical", w2: "idle", wd: "idle" },
    myTok: { w1: "tok1", w2: "none", wd: "none" },
    myExp: { w1: 6, w2: 0, wd: 0 },
    wdOutcome: "pending",
    alertExhausted: false,
  };
  assert.equal(mod.group(base), "执行中");
  assert.equal(mod.group({ ...base, pc: { ...base.pc, w2: "critical" }, myTok: { ...base.myTok, w2: "tok2" }, myExp: { ...base.myExp, w2: 6 } }), "风险拦截");
  assert.equal(mod.group({ ...base, leaseHolder: "none", leaseExp: 0 }), "风险拦截");
  assert.equal(mod.group({ ...base, pc: { ...base.pc, wd: "critical" } }), "风险拦截");
  assert.equal(mod.group({ ...base, wdOutcome: "swallowed_expired" }), "风险拦截");
  assert.equal(mod.group({ ...base, wdOutcome: "exhausted_silent", alertExhausted: false }), "风险拦截");
  assert.match(mod.step("WorkerStaleRelease", base, { ...base, leaseHolder: "none", leaseExp: 0 }), /误删新锁/);
  assert.match(mod.step("WatchdogCatchupAcquire", base, { ...base, wdOutcome: "swallowed_expired" }), /吞掉卡滞租约/);
  assert.match(mod.step("WatchdogCatchupAcquire", base, { ...base, pc: { ...base.pc, wd: "critical" } }), /闯入执行区/);
  assert.match(mod.step("WatchdogExhaustedEscalate", base, { ...base, wdOutcome: "exhausted_silent" }), /静默停跑/);
  assert.throws(() => mod.step("NoSuchAction", base, base), /未映射/);
});

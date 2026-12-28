#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { lexJsTs, scanJsTsModuleSpecifiers } from "../audit/js-lexer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_REL_DIR = "formal/cron-lease-watchdog";
const SPEC_FILENAME = "CronLeaseWatchdog.tla";
const MAIN_CFG_FILENAME = "CronLeaseWatchdog.cfg";
const TLA_RELEASE_TAG = "v1.7.4";
const TLA_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

export const SYNC_COMMIT = "ab8285f";
export const SYNC_COVERED_SHA256 = "b0bd45382104c15eca578dbf64e3f67435fb3e8145cfb5f8a84f3d42bbce72af";
export const COVERED_FILES = Object.freeze([
  "packages/cloud/src/services/systemOpsService.ts",
  "packages/cloud/src/runtime/wxCloudAdapter.ts",
  "formal/cron-lease-watchdog/CronLeaseWatchdog.tla",
  "formal/cron-lease-watchdog/CronLeaseWatchdog.cfg",
]);

export const TIER1_ALLOWED_SUPPORT_IMPORTS = Object.freeze(
  new Set([
    "packages/cloud/src/kit/alertExit.ts",
    "packages/cloud/src/kit/alerts.ts",
    "packages/cloud/src/kit/analytics.ts",
    "packages/cloud/src/kit/concurrency.ts",
    "packages/cloud/src/kit/config.ts",
    "packages/cloud/src/kit/db.ts",
    "packages/cloud/src/kit/ids.ts",
    "packages/cloud/src/kit/ledger.ts",
    "packages/cloud/src/kit/parse.ts",
    "packages/cloud/src/kit/resilience.ts",
    "packages/cloud/src/kit/stateWatch.ts",
    "packages/cloud/src/kit/stockLock.ts",
    "packages/cloud/src/kit/transition.ts",
    "packages/cloud/src/kit/txInvariantCage.ts",
    "packages/cloud/src/ports/index.ts",
  ]),
);

function inOrder(code, markers) {
  let pos = 0;
  for (const m of markers) {
    if (typeof m === "string") {
      const idx = code.indexOf(m, pos);
      if (idx < 0) return false;
      pos = idx + m.length;
    } else {
      const slice = code.slice(pos);
      const match = m.exec(slice);
      if (!match) return false;
      pos += match.index + Math.max(1, match[0].length);
    }
  }
  return true;
}

function sliceBetween(code, startMarker, endMarker) {
  const start = code.indexOf(startMarker);
  if (start < 0) return "";
  const end = endMarker ? code.indexOf(endMarker, start + startMarker.length) : -1;
  return end > start ? code.slice(start, end) : code.slice(start);
}

const tier2Rule = (id, description, check) => Object.freeze({ id, description, check });
const tier2Shell = (file, invariants) => Object.freeze({ file, invariants: Object.freeze(invariants) });

export const TIER2_SHELL_GUARDS = Object.freeze([
  tier2Shell("packages/cloud/src/services/dispatch.ts", [
    tier2Rule(
      "dispatch_tick_lock_ttl_3min",
      "dispatchTickLock keeps canonical lock key and 3-minute TTL (180_000ms) aligned with LeaseTTL",
      (c) =>
        /const\s+DISPATCH_TICK_LOCK_ID\s*=\s*["']dispatchTickLock["']\s*;/.test(c)
        && /const\s+DISPATCH_TICK_LOCK_TTL_MS\s*=\s*180_000\s*;/.test(c),
    ),
    tier2Rule(
      "acquire_dispatch_tick_lock_cas_and_ttl_reclaim",
      "acquireDispatchTickLock delegates dispatchTickLock acquire to kit/db.ts acquireConfigLease with 3-minute TTL",
      (c) =>
        inOrder(
          sliceBetween(c, "async function acquireDispatchTickLock(", "async function releaseDispatchTickLock("),
          [
            "acquireConfigLease<DispatchTickLockDoc>(db, {",
            "key: DISPATCH_TICK_LOCK_ID,",
            "holderId,",
            "ttlMs: DISPATCH_TICK_LOCK_TTL_MS,",
            "nowUtcMs: now,",
            "return res.acquired;",
          ],
        ),
    ),
    tier2Rule(
      "release_dispatch_tick_lock_fenced_by_holder",
      "releaseDispatchTickLock delegates holder-fenced release to kit/db.ts releaseConfigLease and clears holderId/expiresAt",
      (c) =>
        inOrder(
          sliceBetween(c, "async function releaseDispatchTickLock(", "const EMPTY_ORDER_IDS_HOLD_REASON"),
          [
            "releaseConfigLease<DispatchTickLockDoc>(db, {",
            "key: DISPATCH_TICK_LOCK_ID,",
            "holderId,",
            "nowUtcMs: now,",
            'holderId: "", expiresAt: 0, value: { holderId: "", expiresAt: 0 }',
          ],
        ),
    ),
    tier2Rule(
      "dispatch_pool_tick_acquires_lock_and_releases_in_finally",
      "dispatchPoolTick acquires dispatchTickLock before dispatchPoolTickLocked and releases it in finally",
      (c) =>
        inOrder(
          sliceBetween(c, "export async function dispatchPoolTick(", "async function dispatchPoolTickLocked("),
          [
            "if (!(await acquireDispatchTickLock(db, lockHolderId, now))) {",
            "lockContended: true",
            "try {",
            "return await dispatchPoolTickLocked(db, params, now);",
            "} finally {",
            "await releaseDispatchTickLock(db, lockHolderId, now);",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/runtime/routes/system.ts", [
    tier2Rule(
      "cron_route_enforces_assert_cron_caller",
      "cronRoute verifies assertCronCaller before executing any scheduled cron handler",
      (c) => inOrder(c, ["const cronRoute =", "await assertCronCaller(rc.ctx, rc.now);", "return fn(rc, p);"]),
    ),
    tier2Rule(
      "cron_dispatch_tick_wired_via_run_dispatch_tick_cron",
      "cron.dispatchTick routes through cronRoute -> systemOps.runDispatchTickCron -> dispatch.dispatchPoolTick",
      (c) =>
        inOrder(c, [
          '"cron.dispatchTick": cronRoute(',
          "systemOps.runDispatchTickCron(ctx.db, { now,",
          "dispatchTick: (params) => dispatch.dispatchPoolTick(ctx.db, params)",
        ]),
    ),
    tier2Rule(
      "cron_five_minute_watchdog_wired_with_dispatch_tick_catchup",
      "cron.fiveMinuteWatchdog routes through cronRoute -> systemOps.runFiveMinuteWatchdog with envStage and runDispatchTick catchup",
      (c) =>
        inOrder(c, [
          '"cron.fiveMinuteWatchdog": cronRoute(',
          "systemOps.runFiveMinuteWatchdog(ctx.db, {",
          "now, requestId, envStage: ctx.envStage,",
          "runDispatchTick: (dc, dispatchWindow) => dispatch.dispatchPoolTick(ctx.db, { nowUtcMs: now,",
          "dispatchWindow })",
        ]),
    ),
    tier2Rule(
      "scheduled_crons_wired_via_run_tracked_cron_job",
      "dailySettleAndReconcile, dailyDueAndStockAlert, and weeklyGovernance all route through cronRoute -> systemOps.runTrackedCronJob",
      (c) =>
        inOrder(c, [
          '"cron.dailySettleAndReconcile": cronRoute(',
          "systemOps.runTrackedCronJob(ctx.db, {",
          'jobKey: "dailySettleAndReconcile"',
          '"cron.dailyDueAndStockAlert": cronRoute(',
          "systemOps.runTrackedCronJob(ctx.db, {",
          'jobKey: "dailyDueAndStockAlert"',
          '"cron.weeklyGovernance": cronRoute(',
          "systemOps.runTrackedCronJob(ctx.db, {",
          'jobKey: "weeklyGovernance"',
        ]),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/resilience.ts", [
    tier2Rule(
      "cron_health_stale_thresholds_preserved",
      "Watchdog and dispatchTick stale health thresholds stay pinned at 20m / 90m / 14h",
      (c) =>
        /export\s+const\s+FIVE_MINUTE_WATCHDOG_STALE_MS\s*=\s*20\s*\*\s*MINUTE_MS\s*;/.test(c)
        && /export\s+const\s+DISPATCH_TICK_STALE_MS\s*=\s*90\s*\*\s*MINUTE_MS\s*;/.test(c)
        && /export\s+const\s+DISPATCH_TICK_OFFHOURS_STALE_MS\s*=\s*14\s*\*\s*HOUR_MS\s*;/.test(c),
    ),
    tier2Rule(
      "health_check_reads_cron_lease_docs_and_escalates_stale_or_failed",
      "runSystemHealthCheck inspects cronJob_dispatchTick & cronJob_fiveMinuteWatchdog and escalates stale/failed/exhausted runs",
      (c) =>
        inOrder(c, [
          "export async function runSystemHealthCheck(",
          'db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dispatchTick")',
          'db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_fiveMinuteWatchdog")',
          "now - wdLastOkAt > FIVE_MINUTE_WATCHDOG_STALE_MS",
          'if (cronDispatchInfo?.status === "failed") {',
          'escalateCloudCrons(failCount >= 3 ? "red" : "yellow",',
          'const dtFailed = cronDispatchInfo.status === "failed";',
          'const dtStaleRunning = cronDispatchInfo.status === "running" && cronDispatchInfo.startedAt !== null && now - cronDispatchInfo.startedAt > 10 * MINUTE_MS;',
          'escalateCloudCrons(failCount >= 3 ? "red" : "yellow",',
          "const dtStaleThreshold = inDispatchWindow ? DISPATCH_TICK_STALE_MS : DISPATCH_TICK_OFFHOURS_STALE_MS;",
          "if (now - effectiveDtLastOk > dtStaleThreshold)",
        ]),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/config.ts", [
    tier2Rule(
      "dispatch_tick_lock_hard_protected",
      "dispatchTickLock stays hard-protected in HARD_EXACT_CATEGORY enforced by isHardProtectedConfigKey",
      (c) =>
        /\bdispatchTickLock\s*:\s*["']lease["']/.test(sliceBetween(c, "const HARD_EXACT_CATEGORY", "const HARD_PREFIX_CATEGORY"))
        && inOrder(sliceBetween(c, "export function classifyReservedConfigKey(", "export function assertConfigWriteAllowed("), [
          "Object.hasOwn(HARD_EXACT_CATEGORY, key)",
          "hardProtected: true",
          "export const isHardProtectedConfigKey = (k: string): boolean => classifyReservedConfigKey(k)?.hardProtected === true;",
        ]),
    ),
    tier2Rule(
      "merge_system_config_blocks_non_cron_lease_and_alert_writes",
      "mergeSystemConfig enforces assertConfigWriteAllowed for dispatchTickLock, cronJob_*, cronFailWebhook_*, and cronExhaustedWebhook_*",
      (c) =>
        inOrder(sliceBetween(c, "export const LEGACY_OUTBOX_CONFIG_PREFIXES", "export type ReservedConfigCategory"), [
          '"cronFailWebhook_"',
          '"cronExhaustedWebhook_"',
        ])
        && inOrder(sliceBetween(c, "const CRON_WRITERS", "async function upsertConfigDocAtomicRaw("), [
          'const CRON_WRITERS = ["system_cron"] as const;',
          '["cronJob_", "lease", CRON_WRITERS]',
          "...LEGACY_OUTBOX_CONFIG_PREFIXES.map((p) => [p, SYS, CRON_WRITERS] as const)",
          "for (const [p, category, allowedWriters] of SCOPED_PREFIX_POLICY)",
          "export function assertConfigWriteAllowed(",
          "if (ordinaryOnly || policy.hardProtected || !updatedBy || !policy.allowedWriters?.includes(updatedBy))",
          "throw new AppError(ERROR_CODES.FORBIDDEN,",
        ])
        && inOrder(
          sliceBetween(c, "export async function mergeSystemConfig(", "export async function getDefaultSampleWarehouseAddress("),
          ["assertConfigWriteAllowed(cleanKey, updatedBy, opts?.ordinaryOnly);"],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/db.ts", [
    tier2Rule(
      "retryable_tx_conflict_classifier_preserved",
      "isRetryableTxConflictError preserves CloudBase/SQL conflict classification for atomicUpdate retries",
      (c) =>
        inOrder(c, [
          "export const isRetryableTxConflictError =",
          "TRANSACTION_CONFLICT|DATABASE_TRANSACTION_CONFLICT",
        ]),
    ),
    tier2Rule(
      "config_lease_sole_entry_cas_ttl_and_holder_fence",
      "kit/db.ts sole config lease entry enforces TTL expiry check (<= now), atomicUpdate -> insert -> retry CAS, active renewal, holder-fenced release, and direct-write rejection",
      (c) =>
        inOrder(
          sliceBetween(c, "export const CRON_JOB_LEASE_PREFIX", "export type StateDocNonStatusPatch<"),
          [
            'export const CRON_JOB_LEASE_PREFIX = "cronJob_" as const;',
            'export const DISPATCH_TICK_LOCK_KEY = "dispatchTickLock" as const;',
            "export const isConfigLeaseKey =",
            "id.startsWith(CRON_JOB_LEASE_PREFIX) || id === DISPATCH_TICK_LOCK_KEY;",
            "export function assertConfigLeaseWriteAllowed(",
            "if (authorizedConfigLeaseKey.getStore() === id) return;",
            "throw new AppError(",
            "ERROR_CODES.FORBIDDEN,",
            "readLeaseExpiry(doc, fallbackTtlMs) <= now;",
            "async function upsertConfigLeaseCas<",
            "raw.atomicUpdate<T>(COLLECTIONS.CONFIG, key, guard, buildDoc)",
            "if ((await raw.insert<T>(COLLECTIONS.CONFIG, fresh)).inserted) return { updated: true, doc: fresh };",
            "return raw.atomicUpdate<T>(COLLECTIONS.CONFIG, key, guard, buildDoc);",
            "export async function acquireConfigLease<",
            "export async function renewConfigLease<",
            "(cur) => readLeaseHolder(cur) === holderId && !isLeaseExpiredOrFree(cur, opts.nowUtcMs, opts.ttlMs),",
            "export async function releaseConfigLease<",
            "(cur) => readLeaseHolder(cur) === holderId,",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/inMemoryDb.ts", [
    tier2Rule(
      "in_memory_db_atomic_update_and_insert_cas_semantics",
      "MemoryDocBase insertDoc enforces duplicate rejection and atomicUpdateDoc freezes and evaluates guard before mutate",
      (c) =>
        inOrder(
          sliceBetween(c, "class MemoryDocBase {", "const WORLD_INVARIANT_COLLECTIONS"),
          [
            "protected async insertDoc<",
            "assertConfigLeaseWriteAllowed(col, doc._id);",
            "if (this.ops.read(col, doc._id) !== null) return { inserted: false };",
            "protected async putDoc<",
            "assertConfigLeaseWriteAllowed(col, doc._id);",
            "protected async atomicUpdateDoc<",
            "assertConfigLeaseWriteAllowed(col, id);",
            "if (!existing) return { updated: false, doc: null };",
            "if (!guard(deepFreeze(structuredClone(existing)))) return { updated: false, doc: structuredClone(existing) };",
            "const next = mutate(structuredClone(existing));",
            "protected async removeDoc(",
            "assertConfigLeaseWriteAllowed(col, id);",
          ],
        ),
    ),
  ]),
]);

export const REQUIRED_MAIN_INVARIANTS = Object.freeze([
  "TypeOK",
  "NoDualValidLeaseInCritical",
  "LeaseTokenOwnership",
  "WatchdogNoActiveOverlap",
  "NoSwallowedExpiredLease",
  "ExhaustedFailureAlerts",
  "RunningLeaseWellFormed",
]);

export const MUTANT_EXPECTATIONS = Object.freeze({
  no_cas_acquire: ["NoDualValidLeaseInCritical"],
  no_fenced_release: ["LeaseTokenOwnership"],
  watchdog_ignores_active_lease: ["WatchdogNoActiveOverlap"],
  no_ttl_expiry_reclaim: ["NoSwallowedExpiredLease"],
  no_exhaustion_alert: ["ExhaustedFailureAlerts"],
});

function stripTlaComments(src) {
  return src.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\\\*[^\n]*/g, "");
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function parseJavaMajorVersion(javaBin) {
  const res = spawnSync(javaBin, ["-version"], { encoding: "utf8", timeout: 10_000 });
  if (res.status !== 0) return null;
  const text = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
  const m = text.match(/version\s+"(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  const major = Number(m[1]);
  if (major === 1 && m[2]) return Number(m[2]);
  return Number.isFinite(major) ? major : null;
}

function findJavaInDir(dir) {
  if (!fs.existsSync(dir)) return null;
  const exe = process.platform === "win32" ? "java.exe" : "java";
  const direct = [path.join(dir, "bin", exe), path.join(dir, "Contents/Home/bin/java")];
  for (const c of direct) {
    if (fs.existsSync(c)) return c;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = path.join(dir, entry.name);
    for (const rel of [path.join("bin", exe), "Contents/Home/bin/java"]) {
      const p = path.join(sub, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

export function findToolchain(rootDir = ROOT) {
  const toolsDir = path.join(rootDir, ".tools/formal");
  const jdkDir = path.join(toolsDir, "jdk");
  const tlaJar = path.join(toolsDir, "tla2tools.jar");

  let javaBin = null;
  let javaSource = null;

  const localJava = findJavaInDir(jdkDir);
  const localVer = localJava ? parseJavaMajorVersion(localJava) : null;
  if (localJava && localVer !== null && localVer >= 11) {
    javaBin = localJava;
    javaSource = `.tools/formal/jdk (JDK ${localVer})`;
  } else if (process.env.JAVA_HOME) {
    const envJava = findJavaInDir(process.env.JAVA_HOME);
    const envVer = envJava ? parseJavaMajorVersion(envJava) : null;
    if (envJava && envVer !== null && envVer >= 11) {
      javaBin = envJava;
      javaSource = `JAVA_HOME (JDK ${envVer})`;
    }
  }
  if (!javaBin) {
    const pathVer = parseJavaMajorVersion("java");
    if (pathVer !== null && pathVer >= 11) {
      javaBin = "java";
      javaSource = `PATH (JDK ${pathVer})`;
    }
  }

  const jarExists = fs.existsSync(tlaJar) && fs.statSync(tlaJar).isFile();
  let jarSha256 = null;
  let jarValid = false;
  if (jarExists) {
    jarSha256 = sha256File(tlaJar);
    jarValid = jarSha256 === TLA_SHA256;
  }

  return {
    available: Boolean(javaBin && jarValid),
    javaBin,
    javaSource,
    tlaJar: jarExists ? tlaJar : null,
    jarSha256,
    jarValid,
  };
}

export function readInvariantsFromCfg(cfgPath) {
  if (!fs.existsSync(cfgPath)) return [];
  const raw = stripTlaComments(fs.readFileSync(cfgPath, "utf8"));
  const lines = raw.split(/\r?\n/);
  const invs = [];
  let inInvariantsBlock = false;
  const CFG_SECTION_RE =
    /^\s*(?:SPECIFICATION|INIT|NEXT|CONSTANTS?|PROPERTIES|PROPERTY|SYMMETRY|VIEW|CONSTRAINTS?|ACTION_CONSTRAINTS?|CHECK_DEADLOCK|POSTCONDITION|ALIAS|INVARIANT|INVARIANTS)\b/;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const singleM = trimmed.match(/^INVARIANT\s+(\w+)/);
    if (singleM) {
      invs.push(singleM[1]);
      inInvariantsBlock = false;
      continue;
    }
    const blockM = trimmed.match(/^INVARIANTS(?:\s+(.*))?$/);
    if (blockM) {
      inInvariantsBlock = true;
      const rest = (blockM[1] ?? "").trim();
      if (rest) {
        for (const tok of rest.split(/\s+/)) {
          if (/^\w+$/.test(tok)) invs.push(tok);
        }
      }
      continue;
    }
    if (CFG_SECTION_RE.test(trimmed)) {
      inInvariantsBlock = false;
      continue;
    }
    if (inInvariantsBlock) {
      for (const tok of trimmed.split(/\s+/)) {
        if (/^\w+$/.test(tok)) invs.push(tok);
      }
    }
  }
  return [...new Set(invs)];
}

export function validateCronLeaseWatchdogConfigs(rootDir = ROOT) {
  const modelDir = path.join(rootDir, MODEL_REL_DIR);
  const specPath = path.join(modelDir, SPEC_FILENAME);
  const mainCfgPath = path.join(modelDir, MAIN_CFG_FILENAME);
  const mutantsDir = path.join(modelDir, "mutants");
  const errors = [];

  if (!fs.existsSync(specPath) || !fs.statSync(specPath).isFile()) {
    errors.push(`Missing TLA+ spec: ${path.relative(rootDir, specPath)}`);
  }

  let mainInvariants = [];
  if (!fs.existsSync(mainCfgPath) || !fs.statSync(mainCfgPath).isFile()) {
    errors.push(`Missing main config: ${path.relative(rootDir, mainCfgPath)}`);
  } else {
    mainInvariants = readInvariantsFromCfg(mainCfgPath);
    if (mainInvariants.length === 0) {
      errors.push(`${MAIN_CFG_FILENAME} declares 0 invariants — refusing silent pass`);
    }
    for (const req of REQUIRED_MAIN_INVARIANTS) {
      if (!mainInvariants.includes(req)) {
        errors.push(`${MAIN_CFG_FILENAME} missing required invariant '${req}' (found: [${mainInvariants.join(", ")}])`);
      }
    }
  }

  let mutantFiles = [];
  if (!fs.existsSync(mutantsDir) || !fs.statSync(mutantsDir).isDirectory()) {
    errors.push(`Missing mutants directory: ${path.relative(rootDir, mutantsDir)}`);
  } else {
    mutantFiles = fs
      .readdirSync(mutantsDir)
      .filter((f) => f.endsWith(".cfg"))
      .sort();
    const presentNames = new Set(mutantFiles.map((f) => f.replace(/\.cfg$/, "")));
    for (const [expectedName, expectedInvs] of Object.entries(MUTANT_EXPECTATIONS)) {
      if (!presentNames.has(expectedName)) {
        errors.push(`Missing required mutant config '${expectedName}.cfg' in ${path.relative(rootDir, mutantsDir)}`);
        continue;
      }
      const mutantTla = path.join(mutantsDir, `${expectedName}.tla`);
      if (fs.existsSync(mutantTla)) {
        const rawTla = fs.readFileSync(mutantTla, "utf8");
        if (!/^={4,}[ \t]*$/m.test(rawTla)) {
          errors.push(`Mutant spec '${expectedName}.tla' missing closing ==== module delimiter`);
        }
      }
      const mutantInvs = readInvariantsFromCfg(path.join(mutantsDir, `${expectedName}.cfg`));
      for (const inv of expectedInvs) {
        if (!mutantInvs.includes(inv)) {
          errors.push(`Mutant config '${expectedName}.cfg' missing expected invariant '${inv}'`);
        }
      }
    }
    if (mutantFiles.length === 0) {
      errors.push(`No mutant .cfg files found in ${path.relative(rootDir, mutantsDir)}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    specPath,
    mainCfgPath,
    mutantsDir,
    mainInvariants,
    mutantFiles,
  };
}

function parseTlcOutput(output) {
  const violatedInvs = [];
  for (const m of output.matchAll(/Error:\s+Invariant\s+(\w+)\s+is\s+violated\./g)) {
    violatedInvs.push(m[1]);
  }
  const deadlock = /Error:\s+Deadlock reached\./.test(output);
  const syntaxOrSemanticErr =
    /Semantic errors:|Lexical error|Was expecting|Parsing or semantic analysis failed|Exception in thread|TLC threw an unexpected exception/i.test(
      output,
    );
  const modelCompletedOk = /Model checking completed\. No error has been found\./.test(output);
  const statesMatch = output.match(/(\d+)\s+states generated,\s+(\d+)\s+distinct states found/);
  const states = statesMatch ? { generated: Number(statesMatch[1]), distinct: Number(statesMatch[2]) } : null;
  const elapsedMatch = output.match(/Finished in\s+(.+?)\s+at/);
  const elapsed = elapsedMatch ? elapsedMatch[1] : null;
  return { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed };
}

function runTlcIsolated(javaBin, tlaJar, specPath, cfgPath, label, mutantTlaPath = null) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-tlc-cron-${label}-`));
  try {
    const tmpSpec = path.join(workDir, SPEC_FILENAME);
    const tmpCfg = path.join(workDir, "run.cfg");
    const metaDir = path.join(workDir, "meta");
    fs.copyFileSync(specPath, tmpSpec);
    let runSpecName = SPEC_FILENAME;
    if (mutantTlaPath && fs.existsSync(mutantTlaPath)) {
      runSpecName = path.basename(mutantTlaPath);
      fs.copyFileSync(mutantTlaPath, path.join(workDir, runSpecName));
    }
    fs.copyFileSync(cfgPath, tmpCfg);
    fs.mkdirSync(metaDir, { recursive: true });

    const tlcArgs = [
      "-XX:+UseParallelGC",
      "-cp",
      tlaJar,
      "tlc2.TLC",
      "-workers",
      "auto",
      "-cleanup",
      "-metadir",
      metaDir,
      "-config",
      "run.cfg",
      runSpecName,
    ];
    const res = spawnSync(javaBin, tlcArgs, {
      cwd: workDir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000,
    });
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    return { status: res.status, output, parsed: parseTlcOutput(output) };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function resolveLocalModule(rootDir, fromAbs, spec) {
  let base;
  if (spec.startsWith("@wxtz/shared/")) {
    base = path.join(rootDir, "packages/shared/src", spec.slice("@wxtz/shared/".length));
  } else {
    base = path.resolve(path.dirname(fromAbs), spec);
  }
  const candidates = [base];
  if (/\.[cm]?js$/.test(base)) {
    candidates.push(
      base.replace(/\.js$/, ".ts"),
      base.replace(/\.js$/, ".tsx"),
      base.replace(/\.mjs$/, ".mts"),
      base.replace(/\.cjs$/, ".cts"),
    );
  }
  candidates.push(
    `${base}.ts`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.mts"),
    path.join(base, "index.js"),
  );
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

export function collectEffectiveCronLeaseCoveredFiles(rootDir = ROOT, rootFiles = COVERED_FILES) {
  const seen = new Set(rootFiles);
  const mutantsDir = path.join(rootDir, MODEL_REL_DIR, "mutants");
  if (fs.existsSync(mutantsDir)) {
    for (const f of fs.readdirSync(mutantsDir).sort()) {
      if (f.endsWith(".cfg") || f.endsWith(".tla")) {
        seen.add(`${MODEL_REL_DIR}/mutants/${f}`);
      }
    }
  }
  return [...seen].sort();
}

export function checkTier1RelativeSidecars(
  rootDir = ROOT,
  rootFiles = COVERED_FILES,
  allowedImports = TIER1_ALLOWED_SUPPORT_IMPORTS,
) {
  const errors = [];
  const tier1Set = new Set(rootFiles);
  for (const rel of [...rootFiles].sort()) {
    if (!/\.(?:[cm]?[tj]s|[tj]sx)$/.test(rel)) continue;
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const scan = scanJsTsModuleSpecifiers(fs.readFileSync(abs, "utf8"), {
      includeRequire: true,
      includeTypeOnly: true,
    });
    if (scan.unresolvableDynamicCount > 0) {
      errors.push(`Tier-1 file ${rel} has unresolvable dynamic import(...) (fail-closed)`);
    }
    for (const s of scan.specifiers) {
      const spec = s.cleanSpec;
      if (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("@wxtz/shared/")) continue;
      const resolved = resolveLocalModule(rootDir, abs, spec);
      if (!resolved) {
        errors.push(`Tier-1 file ${rel} has unresolved relative import "${spec}" (fail-closed)`);
        continue;
      }
      const targetRel = path.relative(rootDir, resolved).replace(/\\/g, "/");
      if (tier1Set.has(targetRel) || allowedImports.has(targetRel)) continue;
      errors.push(
        `Tier-1 file ${rel} imports unlisted local sidecar ${targetRel} — audit it into COVERED_FILES or TIER1_ALLOWED_SUPPORT_IMPORTS`,
      );
    }
  }
  return [...new Set(errors)];
}

export function checkTier2ShellGuards(rootDir = ROOT) {
  const checkedFiles = TIER2_SHELL_GUARDS.map((entry) => entry.file).sort();
  const failures = [];
  for (const entry of TIER2_SHELL_GUARDS) {
    const abs = path.join(rootDir, entry.file);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      failures.push(`${entry.file}: missing Tier-2 shell file`);
      continue;
    }
    const { codeNoComments } = lexJsTs(fs.readFileSync(abs, "utf8"));
    for (const inv of entry.invariants) {
      if (!inv.check(codeNoComments)) {
        failures.push(`${entry.file} [${inv.id}]: ${inv.description}`);
      }
    }
  }
  return { ok: failures.length === 0, checkedFiles, failures };
}

export function computeCoveredFilesHash(
  rootDir = ROOT,
  effectiveCoveredFiles = collectEffectiveCronLeaseCoveredFiles(rootDir),
) {
  const hash = crypto.createHash("sha256");
  for (const rel of [...effectiveCoveredFiles].sort()) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      hash.update(`${rel}\0MISSING\n`);
      continue;
    }
    hash.update(`${rel}\0${sha256File(abs)}\n`);
  }
  return hash.digest("hex");
}

export function runSanySyntaxCheck(rootDir = ROOT, opts = {}) {
  const specPath = opts.specPath ?? path.join(rootDir, MODEL_REL_DIR, SPEC_FILENAME);
  if (!fs.existsSync(specPath) || !fs.statSync(specPath).isFile()) {
    return { ok: false, skipped: false, errors: [`Missing TLA+ spec: ${path.relative(rootDir, specPath)}`], output: "" };
  }
  const rawSpec = fs.readFileSync(specPath, "utf8");
  const specLines = rawSpec.split(/\r?\n/);
  let closingIdx = -1;
  for (let i = specLines.length - 1; i >= 0; i -= 1) {
    if (/^={4,}[ \t]*$/.test(specLines[i] ?? "")) {
      closingIdx = i;
      break;
    }
  }
  if (closingIdx < 0) {
    return { ok: false, skipped: false, errors: [`${SPEC_FILENAME} missing closing ==== module delimiter`], output: "" };
  }
  const trailing = specLines.slice(closingIdx + 1).join("\n").trim();
  if (trailing.length > 0) {
    return {
      ok: false,
      skipped: false,
      errors: [`${SPEC_FILENAME} contains trailing content after closing ====: ${trailing.slice(0, 80)}`],
      output: "",
    };
  }

  const toolchain = findToolchain(opts.toolchainRootDir ?? rootDir);
  if (!toolchain.available || !toolchain.javaBin || !toolchain.tlaJar) {
    return {
      ok: false,
      skipped: false,
      errors: ["Formal TLA+ toolchain (.tools/formal/tla2tools.jar + Java >= 11) unavailable for SANY syntax check"],
      output: "",
    };
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-sany-cron-"));
  try {
    fs.copyFileSync(specPath, path.join(workDir, SPEC_FILENAME));
    const res = spawnSync(toolchain.javaBin, ["-cp", toolchain.tlaJar, "tla2sany.SANY", SPEC_FILENAME], {
      cwd: workDir,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
    });
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const errors = [];
    if (res.status !== 0) {
      errors.push(`SANY exited with status ${res.status}`);
    }
    if (/(?:Semantic errors:|Fatal errors|Lexical error|Was expecting|Parsing or semantic analysis failed|\*\*\*\s*Errors:|Exception in thread|Aborted)/i.test(output)) {
      errors.push(`SANY reported TLA+ syntax/semantic error in ${SPEC_FILENAME}`);
    }
    if (!/Semantic processing of module CronLeaseWatchdog/.test(output)) {
      errors.push(`SANY did not complete semantic processing of module CronLeaseWatchdog`);
    }
    return { ok: errors.length === 0, skipped: false, errors, output };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function filterSourceCoveredFiles(files) {
  return files.filter((f) => !/\.(?:tla|cfg|mmd)$/.test(f) && path.posix.basename(f) !== "README.md");
}

export function checkSkillSyncParity(rootDir = ROOT, syncCommit = SYNC_COMMIT, opts = {}) {
  const skillRel = ".agents/skills/verify-cron-lease-watchdog-formal/SKILL.md";
  const skillPath = path.join(rootDir, skillRel);
  if (!fs.existsSync(skillPath)) return [`Missing ${skillRel}`];
  const src = fs.readFileSync(skillPath, "utf8");
  const errors = [];
  const m = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COMMIT\*\*[:：]\s*`([0-9a-f]{7,40})`/m);
  if (!m) {
    errors.push(`Could not parse anchored \`- **SYNC_COMMIT**：\\\`<hash>\\\`\` from ${skillRel}`);
  } else {
    const skillHash = m[1];
    if (opts.skipGit) {
      if (skillHash !== syncCommit) {
        errors.push(`SYNC_COMMIT mismatch: check-cron-lease-watchdog.mjs="${syncCommit}" vs SKILL.md="${skillHash}" — keep both synchronized`);
      }
    } else {
      try {
        const resolvedScript = execFileSync("git", ["rev-parse", "--verify", `${syncCommit}^{commit}`], {
          cwd: rootDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        const resolvedSkill = execFileSync("git", ["rev-parse", "--verify", `${skillHash}^{commit}`], {
          cwd: rootDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        if (resolvedScript !== resolvedSkill) {
          errors.push(
            `SYNC_COMMIT mismatch: check-cron-lease-watchdog.mjs="${syncCommit}" (${resolvedScript.slice(0, 12)}) vs SKILL.md="${skillHash}" (${resolvedSkill.slice(0, 12)}) — keep both synchronized`,
          );
        }
      } catch (err) {
        errors.push(
          `SYNC_COMMIT git resolution failed (script="${syncCommit}", SKILL.md="${skillHash}"): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : SYNC_COVERED_SHA256;
  if (typeof syncCoveredSha256 !== "string" || !/^[0-9a-f]{64}$/.test(syncCoveredSha256)) {
    errors.push(`SYNC_COVERED_SHA256 is missing or invalid ("${String(syncCoveredSha256 ?? "")}") — refusing fail-open`);
  } else {
    const hm = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COVERED_SHA256\*\*[:：]\s*`([0-9a-f]{64})`/m);
    if (!hm) {
      errors.push(`Could not parse anchored \`- **SYNC_COVERED_SHA256**：\\\`<sha256>\\\`\` from ${skillRel}`);
    } else if (hm[1] !== syncCoveredSha256) {
      errors.push(
        `SYNC_COVERED_SHA256 mismatch: check-cron-lease-watchdog.mjs="${syncCoveredSha256.slice(0, 12)}" vs SKILL.md="${hm[1].slice(0, 12)}" — keep both synchronized`,
      );
    }
  }
  const coveredFiles = opts.coveredFiles ?? COVERED_FILES;
  for (const rel of coveredFiles) {
    if (!src.includes(`\`${rel}\``)) {
      errors.push(`COVERED_FILES entry missing from ${skillRel}: \`${rel}\``);
    }
  }
  for (const entry of TIER2_SHELL_GUARDS) {
    if (!src.includes(`\`${entry.file}\``)) {
      errors.push(`TIER2_SHELL_GUARDS entry missing from ${skillRel}: \`${entry.file}\``);
    }
  }
  return errors;
}

export function evaluateCronLeaseWatchdogDrift(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const syncCommit = opts.syncCommit ?? SYNC_COMMIT;
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : SYNC_COVERED_SHA256;
  const rootFiles = opts.coveredFiles ?? COVERED_FILES;
  const effectiveCoveredFiles = collectEffectiveCronLeaseCoveredFiles(rootDir, rootFiles);
  const actualCoveredSha256 = computeCoveredFilesHash(rootDir, effectiveCoveredFiles);
  const coveredHashMatched = Boolean(syncCoveredSha256) && actualCoveredSha256 === syncCoveredSha256;
  const sidecarMismatches = checkTier1RelativeSidecars(rootDir, rootFiles);
  const tier2Report = checkTier2ShellGuards(rootDir);
  const cfgValidation = validateCronLeaseWatchdogConfigs(rootDir);
  const skillMismatches = checkSkillSyncParity(rootDir, syncCommit, {
    skipGit: opts.skipGit,
    syncCoveredSha256,
    coveredFiles: rootFiles,
  });
  const sany = opts.skipSany
    ? { ok: true, skipped: true, errors: [], output: "" }
    : runSanySyntaxCheck(rootDir, { specPath: cfgValidation.specPath, toolchainRootDir: opts.toolchainRootDir });

  let committedDiff = "";
  let workingDiff = "";
  let staleSyncCommits = [];
  let gitError = null;
  if (!opts.skipGit) {
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", syncCommit, "HEAD"], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      committedDiff = execFileSync("git", ["diff", "--stat", `${syncCommit}..HEAD`, "--", ...effectiveCoveredFiles], {
        cwd: rootDir,
        encoding: "utf8",
      }).trim();
      workingDiff = execFileSync("git", ["status", "--short", "--", ...effectiveCoveredFiles], {
        cwd: rootDir,
        encoding: "utf8",
      }).trim();
      const sourceCoveredFiles = filterSourceCoveredFiles(effectiveCoveredFiles);
      if (sourceCoveredFiles.length > 0) {
        const revListOut = execFileSync("git", ["rev-list", "--oneline", `${syncCommit}..HEAD`, "--", ...sourceCoveredFiles], {
          cwd: rootDir,
          encoding: "utf8",
        }).trim();
        staleSyncCommits = revListOut ? revListOut.split(/\r?\n/).filter(Boolean) : [];
      }
    } catch (err) {
      gitError = err instanceof Error ? err.message : String(err);
    }
  }

  const coveredHashMismatch = coveredHashMatched
    ? null
    : `Covered files SHA-256 mismatch: expected="${String(syncCoveredSha256).slice(0, 12)}" vs actual="${actualCoveredSha256.slice(0, 12)}"`;
  const staleSyncMismatch = staleSyncCommits.length === 0
    ? null
    : `SYNC_COMMIT ${syncCommit} is stale: ${staleSyncCommits.length} commit(s) modified covered source files since SYNC_COMMIT (${staleSyncCommits.join("; ")}) — audit diffs, run full TLC, and advance SYNC_COMMIT`;
  const ok = Boolean(
    coveredHashMatched
    && staleSyncCommits.length === 0
    && !gitError
    && sidecarMismatches.length === 0
    && tier2Report.ok
    && cfgValidation.ok
    && skillMismatches.length === 0
    && sany.ok,
  );
  return {
    ok,
    hasDrift: !ok,
    syncCommit,
    syncCoveredSha256,
    actualCoveredSha256,
    coveredHashMatched,
    coveredHashMismatch,
    staleSyncCommits,
    staleSyncMismatch,
    effectiveCoveredFiles,
    sidecarMismatches,
    tier2CheckedFiles: tier2Report.checkedFiles,
    tier2Failures: tier2Report.failures,
    committedDiff,
    workingDiff,
    cfgValidation,
    skillMismatches,
    sany,
    gitError,
  };
}

function collectDriftErrors(drift) {
  const errs = [];
  if (drift.coveredHashMismatch) errs.push(drift.coveredHashMismatch);
  if (drift.staleSyncMismatch) errs.push(drift.staleSyncMismatch);
  if (drift.gitError) errs.push(`git ancestry/diff check failed: ${drift.gitError}`);
  errs.push(...drift.sidecarMismatches);
  errs.push(...drift.tier2Failures);
  errs.push(...drift.skillMismatches);
  errs.push(...drift.cfgValidation.errors);
  errs.push(...drift.sany.errors);
  return errs;
}

function printCronLeaseDriftReport(opts = {}) {
  const report = evaluateCronLeaseWatchdogDrift(opts);
  console.log(
    `\n=== CronLeaseWatchdog Dual-Tier Drift & Syntax Check (SYNC_COMMIT=${report.syncCommit}, tier1Sha256=${report.actualCoveredSha256.slice(0, 12)}, ${report.effectiveCoveredFiles.length} Tier-1 files, ${report.tier2CheckedFiles.length} Tier-2 shells) ===`,
  );
  if (report.coveredHashMismatch) console.error(`[DRIFT] ${report.coveredHashMismatch}`);
  if (report.staleSyncMismatch) console.error(`[DRIFT] ${report.staleSyncMismatch}`);
  if (report.committedDiff) {
    console.error("[DRIFT] Committed changes in Tier-1 covered files since SYNC_COMMIT:");
    console.error(report.committedDiff);
  }
  if (report.workingDiff) {
    console.error("[DRIFT] Uncommitted working-tree changes in Tier-1 covered files:");
    console.error(report.workingDiff);
  }
  for (const e of report.sidecarMismatches) console.error(`[SIDECAR] ${e}`);
  for (const e of report.tier2Failures) console.error(`[TIER2] ${e}`);
  for (const e of report.skillMismatches) console.error(`[PARITY] ${e}`);
  for (const e of report.cfgValidation.errors) console.error(`[CONFIG] ${e}`);
  for (const e of report.sany.errors) console.error(`[SANY] ${e}`);
  if (!report.sany.ok && report.sany.output) console.error(report.sany.output);
  if (report.gitError) {
    console.error(`[DRIFT] Unable to verify SYNC_COMMIT ancestry / git diff (${report.gitError}) — failing closed`);
  }
  if (report.ok) {
    console.log("Clean: zero drift in Tier-1 covered files (non-transitive SHA-256 + fail-closed relative-sidecar guard), all Tier-2 shell invariants passed, config/SKILL parity ok, and SANY syntax check passed.");
  }
  return report;
}

function makeCheckResult(overrides) {
  return {
    ok: false,
    cfgOnly: false,
    driftOnly: false,
    bootstrapOnly: false,
    drift: null,
    validation: null,
    mainPassed: false,
    main: null,
    mutants: [],
    errors: [],
    ...overrides,
  };
}

export function runCronLeaseWatchdogCheck(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const cfgOnly = Boolean(opts.cfgOnly);
  const driftOnly = Boolean(opts.driftOnly);
  const allowDrift = Boolean(opts.allowDrift);
  const mainOnly = Boolean(opts.mainOnly);
  const bootstrapOnly = Boolean(opts.bootstrapOnly);
  const onlyMutant = opts.onlyMutant ?? null;
  const showTrace = Boolean(opts.showTrace);
  const silent = Boolean(opts.silent);
  const log = (...m) => { if (!silent) console.log(...m); };
  const logErr = (...m) => { if (!silent) console.error(...m); };

  if (bootstrapOnly) {
    const toolchain = findToolchain(rootDir);
    if (!toolchain.available) {
      const errMsg = !toolchain.javaBin
        ? "Java >= 11 not found in .tools/formal/jdk, JAVA_HOME, or PATH. Run `npm run formal:dispatch-reship -- --bootstrap-only` first."
        : !toolchain.tlaJar
          ? `Missing ${path.join(rootDir, ".tools/formal/tla2tools.jar")}. Run \`npm run formal:dispatch-reship -- --bootstrap-only\` first.`
          : `tla2tools.jar SHA-256 mismatch (expected ${TLA_SHA256}, actual ${toolchain.jarSha256}).`;
      logErr(`[toolchain] ${errMsg}`);
      return makeCheckResult({ bootstrapOnly: true, errors: [errMsg] });
    }
    log(`[bootstrap-only] Java: ${toolchain.javaSource}`);
    log(`[bootstrap-only] TLC:  ${TLA_RELEASE_TAG} (sha256:${toolchain.jarSha256.slice(0, 12)}...)`);
    return makeCheckResult({ ok: true, bootstrapOnly: true });
  }

  if (driftOnly) {
    const drift = silent ? evaluateCronLeaseWatchdogDrift({ rootDir }) : printCronLeaseDriftReport({ rootDir });
    const driftErrors = collectDriftErrors(drift);
    if (!drift.ok) {
      logErr(
        "\n[FAIL] Formal cron-lease-watchdog drift/syntax check failed. Update formal/cron-lease-watchdog/CronLeaseWatchdog.tla if needed, run `node scripts/formal/check-cron-lease-watchdog.mjs --allow-drift`, and sync SYNC_COMMIT & SYNC_COVERED_SHA256 in both scripts/formal/check-cron-lease-watchdog.mjs and .agents/skills/verify-cron-lease-watchdog-formal/SKILL.md.",
      );
    }
    return makeCheckResult({ ok: drift.ok, driftOnly: true, drift, validation: drift.cfgValidation, errors: driftErrors });
  }

  const validation = validateCronLeaseWatchdogConfigs(rootDir);
  if (!validation.ok) {
    for (const e of validation.errors) logErr(`[CONFIG] ${e}`);
    return makeCheckResult({ cfgOnly, validation, errors: [...validation.errors] });
  }

  if (cfgOnly) {
    log(
      `[cfg-only] Validated ${SPEC_FILENAME}, ${MAIN_CFG_FILENAME} (${validation.mainInvariants.length} invariants), and ${validation.mutantFiles.length} mutant configs.`,
    );
    return makeCheckResult({ ok: true, cfgOnly: true, validation });
  }

  const toolchain = findToolchain(rootDir);
  if (!toolchain.available) {
    const errMsg = !toolchain.javaBin
      ? "Java >= 11 not found in .tools/formal/jdk, JAVA_HOME, or PATH. Run `npm run formal:dispatch-reship -- --bootstrap-only` first."
      : !toolchain.tlaJar
        ? `Missing ${path.join(rootDir, ".tools/formal/tla2tools.jar")}. Run \`npm run formal:dispatch-reship -- --bootstrap-only\` first.`
        : `tla2tools.jar SHA-256 mismatch (expected ${TLA_SHA256}, actual ${toolchain.jarSha256}).`;
    logErr(`[toolchain] ${errMsg}`);
    return makeCheckResult({ validation, errors: [errMsg] });
  }

  log(`[toolchain] Java: ${toolchain.javaSource}`);
  log(`[toolchain] TLC:  ${TLA_RELEASE_TAG} (sha256:${toolchain.jarSha256.slice(0, 12)}...)`);

  const drift = silent ? evaluateCronLeaseWatchdogDrift({ rootDir }) : printCronLeaseDriftReport({ rootDir });
  const errors = [];
  if (!drift.sany.ok) {
    return makeCheckResult({ drift, validation, errors: [...drift.sany.errors] });
  }
  if (!drift.ok) {
    if (allowDrift) {
      logErr("[WARN] --allow-drift active; proceeding with TLC for iterative modeling ONLY (NOT valid for gate pass).");
    } else {
      logErr(
        "[FAIL] Covered source/model drift detected — refusing to exit 0 until CronLeaseWatchdog.tla, SYNC_COMMIT & SYNC_COVERED_SHA256 are reconciled (pass --allow-drift only while editing the model).",
      );
      errors.push(...collectDriftErrors(drift));
    }
  }
  let mainPassed = true;
  let mainResult = null;

  if (!onlyMutant) {
    log(`\n=== Main Model (${MAIN_CFG_FILENAME}) ===`);
    const run = runTlcIsolated(toolchain.javaBin, toolchain.tlaJar, validation.specPath, validation.mainCfgPath, "main");
    const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
    const statsStr = states
      ? `${states.generated} generated, ${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}`
      : `exit=${run.status}`;
    mainPassed = Boolean(modelCompletedOk && !deadlock && !syntaxOrSemanticErr && violatedInvs.length === 0);
    mainResult = {
      passed: mainPassed,
      violatedInvs,
      deadlock,
      syntaxOrSemanticErr,
      modelCompletedOk,
      states,
      elapsed,
      output: run.output,
    };
    if (mainPassed) {
      log(`  [PASS] All ${validation.mainInvariants.length} invariants hold, 0 deadlocks [${statsStr}]`);
    } else {
      const reason = syntaxOrSemanticErr
        ? "TLA+ syntax/semantic error"
        : deadlock
          ? "Deadlock reached"
          : violatedInvs.length > 0
            ? `violated ${violatedInvs.join(", ")}`
            : `unexpected TLC termination (exit=${run.status})`;
      logErr(`  [FAIL] ${MAIN_CFG_FILENAME}: ${reason} [${statsStr}]`);
      if (showTrace || syntaxOrSemanticErr) logErr(run.output);
      errors.push(`Main model failed: ${reason}`);
    }
  }

  const mutantResults = [];
  if (!mainOnly) {
    const targetFiles = onlyMutant
      ? validation.mutantFiles.filter((f) => f === `${onlyMutant}.cfg` || f === onlyMutant)
      : validation.mutantFiles;
    if (onlyMutant && targetFiles.length === 0) {
      const msg = `--mutant '${onlyMutant}' matched 0 mutant configs in ${path.relative(rootDir, validation.mutantsDir)}`;
      logErr(`  [FAIL] ${msg}`);
      errors.push(msg);
    }

    log(`\n=== Mutants (${targetFiles.length}) ===`);
    for (const file of targetFiles) {
      const name = file.replace(/\.cfg$/, "");
      const cfgPath = path.join(validation.mutantsDir, file);
      const mutantTlaPath = path.join(validation.mutantsDir, `${name}.tla`);
      const expected = MUTANT_EXPECTATIONS[name] ?? [];
      const run = runTlcIsolated(
        toolchain.javaBin,
        toolchain.tlaJar,
        validation.specPath,
        cfgPath,
        `mutant-${name}`,
        fs.existsSync(mutantTlaPath) ? mutantTlaPath : null,
      );
      const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
      const statsStr = states ? `${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}` : `exit=${run.status}`;

      const caught =
        !syntaxOrSemanticErr
        && !deadlock
        && violatedInvs.length > 0
        && (expected.length === 0 || violatedInvs.some((v) => expected.includes(v)));

      mutantResults.push({
        name,
        passed: caught,
        violatedInvs,
        expected,
        deadlock,
        syntaxOrSemanticErr,
        modelCompletedOk,
        states,
        elapsed,
        output: run.output,
      });

      if (caught) {
        log(`  [PASS] ${name}: caught (${violatedInvs.join(", ")}) [${statsStr}]`);
      } else {
        const reason = syntaxOrSemanticErr
          ? "TLA+ syntax/semantic error"
          : deadlock
            ? "Deadlock reached instead of expected invariant"
            : violatedInvs.length > 0
              ? `violated ${violatedInvs.join(", ")} (expected ${expected.join("|")})`
              : modelCompletedOk
                ? "NOT CAUGHT (model passed!)"
                : `unexpected TLC termination (exit=${run.status})`;
        logErr(`  [FAIL] ${name}: ${reason} [${statsStr}]`);
        if (showTrace || syntaxOrSemanticErr) logErr(run.output);
        errors.push(`Mutant ${name} failed: ${reason}`);
      }
    }
  }

  const modelOk = (onlyMutant ? true : mainPassed) && mutantResults.every((m) => m.passed);
  if (modelOk) {
    log(`\n[formal] TLC verified covered files SHA-256: ${drift.actualCoveredSha256}`);
  }
  const ok = errors.length === 0 && modelOk;
  return {
    ok,
    cfgOnly: false,
    driftOnly: false,
    drift,
    validation,
    mainPassed,
    main: mainResult,
    mutants: mutantResults,
    errors,
  };
}

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "bootstrap-only": { type: "boolean", default: false },
      "cfg-only": { type: "boolean", default: false },
      "drift-only": { type: "boolean", default: false },
      "allow-drift": { type: "boolean", default: false },
      "main-only": { type: "boolean", default: false },
      trace: { type: "boolean", default: false },
      mutant: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  return {
    cfgOnly: Boolean(values["cfg-only"]),
    driftOnly: Boolean(values["drift-only"]),
    allowDrift: Boolean(values["allow-drift"]),
    mainOnly: Boolean(values["main-only"]),
    bootstrapOnly: Boolean(values["bootstrap-only"]),
    showTrace: Boolean(values.trace),
    onlyMutant: values.mutant ?? null,
  };
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const cli = parseCliArgs(process.argv.slice(2));
  const result = runCronLeaseWatchdogCheck(cli);
  process.exit(result.ok ? 0 : 1);
}

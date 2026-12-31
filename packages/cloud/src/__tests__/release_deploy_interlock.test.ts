import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_PROD_API_URL, DEFAULT_PROD_ENV_ID } from "@wxtz/shared";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const RELEASE_SCRIPT = path.join(ROOT, "scripts/release-deploy.mjs");
const ROLLBACK_SCRIPT = path.join(ROOT, "scripts/release-rollback.mjs");
const GOVERNOR_SCRIPT = path.join(ROOT, "scripts/release-governor.mjs");
const DAEMON_SCRIPT = path.join(ROOT, "scripts/manage-daemons.mjs");
const CHECK_CI_SCRIPT = path.join(ROOT, "scripts/check-remote-ci.mjs");
const ENSURE_INDEXES_SCRIPT = path.join(ROOT, "scripts/ensure-indexes.mjs");

type CmdResult = {
  status: number;
  stdout: string;
  stderr: string;
  error: string | null;
};

type CallRecord = {
  cmd: string;
  args: string[];
};

type ReleaseDeployResult = {
  ok: boolean;
  blockedAt: string | null;
  target: string;
  envId: string;
  dryRun: boolean;
  confirmed: boolean;
  rolledBack?: boolean;
  rollbackTarget?: string | null;
  steps: Array<{ name: string; status: string; exitCode?: number; cstTime?: string; reason?: string }>;
  plan: Array<{ name: string; target: string; cmd: string; args: string[]; mutatesCloud: boolean }>;
  executed: Array<{ name: string; cmd: string; args: string[]; status: number }>;
  error?: string;
};

type ReleaseDeployModule = {
  isWithinSafeReleaseWindowCst: (nowUtcMs: number) => boolean;
  parseCliArgs: (argv: string[]) => {
    target: string;
    dryRun: boolean;
    confirmProdRelease: boolean;
    envId: string;
    allowUnverifiedCi: string | null;
    emergencyWindowReason: string | null;
    help: boolean;
  };
  runReleaseDeploy: (opts: {
    rootDir?: string;
    target?: string;
    dryRun?: boolean;
    confirmProdRelease?: boolean;
    envId?: string;
    allowUnverifiedCi?: string | null;
    emergencyWindowReason?: string | null;
    nowUtcMs?: number;
    nodeBin?: string;
    tcbBin?: string;
    releaseMeta?: { version: string; gitSha: string; releaseId: string };
    afterFnDeployHook?: (ctx: { envId: string; target: string }) => { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
    probeFn?: (ctx: { phase: string; envId: string; apiUrl?: string; expectedGitSha?: string; checkHosting?: boolean; checkWorkstation?: boolean }) => { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
    rollbackFn?: (ctx: { target: string; envId: string; confirmRollback: boolean }) => { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
    archiveReleaseFn?: (opts: Record<string, unknown>) => unknown;
    recordHistoryFn?: (releasesRoot: string, entry: Record<string, unknown>) => unknown;
    readLedgerFn?: (releasesRoot: string) => Array<Record<string, unknown>>;
    recordLedgerFn?: (releasesRoot: string, entry: Record<string, unknown>) => unknown;
    authorizeReleaseFn?: (opts: Record<string, unknown>) => { allowed: boolean; autoApproved: boolean; mode: string; reason: string };
    changedFiles?: string[];
    recordWindowAuditFn?: (releasesRoot: string, entry: Record<string, unknown>) => unknown;
    checkDeployConfigExists?: (dir: string) => boolean;
    runCmd?: (cmd: string, args: string[], ctx: { cwd: string }) => CmdResult;
  }) => Promise<ReleaseDeployResult & { autoApproved?: boolean; governor?: { stage: number; riskClass: string; touchesLedger: boolean; pureDocsOrTest: boolean; auth: { allowed: boolean; autoApproved: boolean; mode: string } } }>;
};

type GovernorModule = {
  MAX_INCIDENT_RATE: number;
  STAGE_1_CLEAN_STREAK: number;
  STAGE_2_CLEAN_STREAK: number;
  classifyReleaseRisk: (changedFiles: string[] | null, targets?: string[]) => {
    riskClass: "low_static" | "routine_service" | "human_red_line";
    touchesLedger: boolean;
    pureDocsOrTest: boolean;
    unknownDiff?: boolean;
    reasons: string[];
  };
  getGitChangedFiles: (rootDir: string, baseRef?: string, headRef?: string) => string[] | null;
  evaluateReleaseGovernor: (entries: Array<Record<string, unknown>>) => {
    stage: number;
    prodArtifactPromotions: number;
    prodRollbacks: number;
    escapedProdIncidents: number;
    numeratorEvents: number;
    incidentOrRollbackRate: number;
    withinBudget: boolean;
    consecutiveCleanPromotions: number;
    excludedDocsOrTestCount: number;
    excludedFleverBlockedCount: number;
    excludedNonArtifactCount: number;
    ignoredOutOfWindowIncidentsCount: number;
    breakerActive: boolean;
    recoveryFixRequired: boolean;
  };
  authorizeRelease: (opts: {
    evaluation: { stage: number; consecutiveCleanPromotions: number; recoveryFixRequired: boolean };
    riskClass: string;
    touchesLedger: boolean;
    insideWindow: boolean;
    confirmProdRelease: boolean;
  }) => { allowed: boolean; autoApproved: boolean; mode: string; reason: string };
  detectIncidentsFromHealthCheck: (healthJson: Record<string, unknown>, nowUtcMs?: number) => Array<{ category: string; summary: string }>;
  parseGovernorCliArgs: (argv: string[]) => Record<string, unknown>;
};

type RollbackModule = {
  archiveReleaseArtifacts: (opts: {
    rootDir?: string;
    releaseMeta: { version: string; gitSha: string; shortSha?: string; releaseId: string };
    targets: string[];
    envId: string;
    workstationReleaseId?: string | null;
    adminDistDir?: string;
    cloudDistDir?: string;
    releasesRoot: string;
  }) => { archiveDir: string; manifest: Record<string, unknown> };
  verifyReleaseArchive: (archiveDir: string) => { ok: boolean; error: string | null; manifest: Record<string, unknown> | null };
  parseRollbackCliArgs: (argv: string[]) => Record<string, unknown>;
  runReleaseRollback: (opts: {
    rootDir?: string;
    releasesRoot?: string;
    to?: string | null;
    target?: string;
    envId?: string;
    dryRun?: boolean;
    confirmRollback?: boolean;
    recordLedger?: boolean;
    cloudDistDir?: string;
    adminDistDir?: string;
    nodeBin?: string;
    tcbBin?: string;
    archiveReleaseFn?: (opts: Record<string, unknown>) => unknown;
    recordHistoryFn?: (releasesRoot: string, entry: Record<string, unknown>) => unknown;
    recordLedgerFn?: (releasesRoot: string, entry: Record<string, unknown>) => unknown;
    checkDeployConfigExists?: (dir: string) => boolean;
    runCmd?: (cmd: string, args: string[], ctx: { cwd: string }) => CmdResult;
  }) => ReleaseDeployResult & { releaseId?: string };
};

type DaemonModule = {
  buildPlist: (svc: Record<string, unknown>, opts?: { workstationHome?: string; repoRoot?: string; nodeBin?: string; logDir?: string }) => string;
  evaluateWorkstationDrainSafety: (opts: {
    statusPayload?: Record<string, unknown> | null;
    walEntries?: Array<Record<string, unknown>> | null;
    statusHttpOk?: boolean;
    walError?: string | null;
    allowOffline?: boolean;
  }) => { ok: boolean; reason: string };
  atomicSwitchSymlink: (linkPath: string, targetDir: string) => { linkPath: string; targetDir: string };
  deployWorkstationRelease: (opts: Record<string, unknown>) => Promise<{ ok: boolean; releaseId: string; currentLink: string; releaseDir: string; previousTarget: string | null }>;
  rollbackWorkstationRelease: (opts: Record<string, unknown>) => Promise<{ ok: boolean; releaseId: string; targetDir: string }>;
};

type RemoteCiModule = {
  checkRemoteCi: (
    rootDir: string,
    opts?: {
      commitRef?: string;
      allowReason?: string | null;
      requiredChecks?: string[];
      env?: NodeJS.ProcessEnv;
      cwd?: string;
    },
  ) => {
    ok: boolean;
    bypassed: boolean;
    allowReason: string | null;
    commitSha: string;
    pushedToOrigin: boolean;
    auditPath?: string;
    summary: string;
  };
};

async function loadModules() {
  const releaseMod = (await import(pathToFileURL(RELEASE_SCRIPT).href)) as ReleaseDeployModule;
  const rollbackMod = (await import(pathToFileURL(ROLLBACK_SCRIPT).href)) as RollbackModule;
  const governorMod = (await import(pathToFileURL(GOVERNOR_SCRIPT).href)) as GovernorModule;
  const daemonMod = (await import(pathToFileURL(DAEMON_SCRIPT).href)) as DaemonModule;
  const remoteCiMod = (await import(pathToFileURL(CHECK_CI_SCRIPT).href)) as RemoteCiModule;
  return { releaseMod, rollbackMod, governorMod, daemonMod, remoteCiMod };
}

function makeFakeRunner(overrides: Record<string, Partial<CmdResult>> = {}) {
  const calls: CallRecord[] = [];
  const runCmd = (cmd: string, args: string[], _ctx: { cwd: string }): CmdResult => {
    calls.push({ cmd, args });
    const key = [cmd, ...args].join(" ");
    for (const [pattern, res] of Object.entries(overrides)) {
      if (key.includes(pattern)) {
        return {
          status: res.status ?? 0,
          stdout: res.stdout ?? "",
          stderr: res.stderr ?? "",
          error: res.error ?? null,
        };
      }
    }
    return { status: 0, stdout: "", stderr: "", error: null };
  };
  return { calls, runCmd };
}

test("check-remote-ci appends JSONL audit entry on --allow-unverified-ci bypass", async () => {
  const { remoteCiMod } = await loadModules();
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ci-audit-"));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-fake-gh-"));
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Audit Bot"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "audit@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/example/repo.git"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(repoDir, "a.txt"), "v1\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

    const fakeGh = path.join(binDir, "gh");
    fs.writeFileSync(
      fakeGh,
      `#!${process.execPath}\nconsole.log(JSON.stringify({ check_runs: [{ id: 1, name: "Verify", status: "completed", conclusion: "failure" }, { id: 2, name: "Build", status: "in_progress", conclusion: null }] }));\n`,
      { mode: 0o755 },
    );

    const res = remoteCiMod.checkRemoteCi(repoDir, {
      commitRef: "HEAD",
      allowReason: "emergency hotfix verified manually",
      requiredChecks: ["Verify", "Build", "Smoke"],
      env: { WXTZ_GH_BIN: fakeGh },
      cwd: repoDir,
    });
    assert.equal(res.ok, true);
    assert.equal(res.bypassed, true);
    assert.equal(res.commitSha, headSha);
    const auditPath = res.auditPath ?? "";
    assert.ok(auditPath.endsWith(".local-dev/ci-bypass-audit.jsonl"));
    assert.match(res.summary, /ci-bypass-audit\.jsonl/);

    const lines = fs.readFileSync(auditPath, "utf8").trim().split(/\r?\n/);
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
    assert.equal(entry.commitSha, headSha);
    assert.equal(entry.reason, "emergency hotfix verified manually");
    assert.equal(entry.missingCount, 1);
    assert.equal(entry.pendingCount, 1);
    assert.equal(entry.failedCount, 1);
    assert.equal(entry.pushedToOrigin, true);
    assert.equal(entry.cwd, repoDir);
    assert.equal(typeof entry.timestamp, "string");
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("ensure-indexes --dry-run validates spec and prints JSON plan without invoking tcb", () => {
  const res = spawnSync(process.execPath, [ENSURE_INDEXES_SCRIPT, "--dry-run", "--apply"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, WXTZ_TCB_BIN: "/nonexistent-tcb-binary" },
  });
  assert.equal(res.status, 0, res.stderr);
  const plan = JSON.parse(res.stdout) as {
    ok: boolean;
    dryRun: boolean;
    collectionCount: number;
    totalIndexes: number;
    tables: Array<{ tableName: string; indexes: Array<{ name: string; keys: Array<{ field: string; direction: number }> }> }>;
  };
  assert.equal(plan.ok, true);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.collectionCount, plan.tables.length);
  assert.ok(plan.totalIndexes > 0);
});

test("BP11-07: ensure-indexes --apply degrades sparse+unique indexes to MgoIsUnique:false on CloudBase UpdateTable while keeping non-sparse unique indexes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp11-07-idx-"));
  try {
    const logPath = path.join(tmp, "tcb-calls.jsonl");
    const fakeTcb = path.join(tmp, "fake-tcb");
    fs.writeFileSync(
      fakeTcb,
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const bodyIdx = args.indexOf("--body");
const payload = bodyIdx >= 0 ? JSON.parse(args[bodyIdx + 1]) : {};
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ action: args[2], payload }) + "\\n");
process.stdout.write("{}");
`,
      { mode: 0o755 },
    );
    const res = spawnSync(process.execPath, [ENSURE_INDEXES_SCRIPT, "--apply", "--env-id", "test-env-123"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, WXTZ_TCB_BIN: fakeTcb },
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout) as { ok: boolean; degradedSparseUniqueIndexes: string[] };
    assert.equal(out.ok, true);
    assert.ok(out.degradedSparseUniqueIndexes.includes("users.uk_buyerOpenid"));
    assert.ok(out.degradedSparseUniqueIndexes.includes("users.uk_weaverOpenid"));
    assert.ok(out.degradedSparseUniqueIndexes.includes("users.uk_weaverNo"));
    assert.ok(out.degradedSparseUniqueIndexes.includes("payments.uk_wxTransactionId"));
    assert.ok(out.degradedSparseUniqueIndexes.includes("weaverAccounts.uk_userId"));

    const calls = fs.readFileSync(logPath, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l) as {
      action: string;
      payload: { TableName?: string; CreateIndexes?: Array<{ IndexName?: string; MgoKeySchema?: { MgoIsUnique?: boolean } }> };
    });
    const findIsUnique = (table: string, index: string) =>
      calls.find((c) => c.action === "UpdateTable" && c.payload.TableName === table && c.payload.CreateIndexes?.[0]?.IndexName === index)
        ?.payload.CreateIndexes?.[0]?.MgoKeySchema?.MgoIsUnique;

    assert.equal(findIsUnique("users", "uk_buyerOpenid"), false);
    assert.equal(findIsUnique("users", "uk_weaverOpenid"), false);
    assert.equal(findIsUnique("users", "uk_weaverNo"), false);
    assert.equal(findIsUnique("payments", "uk_wxTransactionId"), false);
    assert.equal(findIsUnique("weaverAccounts", "uk_userId"), false);
    assert.equal(findIsUnique("users", "uk_phone"), true);
    assert.equal(findIsUnique("reviewers", "uk_username"), true);
    assert.equal(findIsUnique("payments", "uk_outTradeNo"), true);
    assert.match(res.stderr, /UpdateTable lacks Sparse:true/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ensure-indexes --apply skips already-existing indexes from DescribeTable and drops superseded strict-prefix indexes without hitting 20-index overrun", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-idx-20cap-"));
  try {
    const logPath = path.join(tmp, "tcb-calls.jsonl");
    const fakeTcb = path.join(tmp, "fake-tcb");
    fs.writeFileSync(
      fakeTcb,
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const action = args[2];
const bodyIdx = args.indexOf("--body");
const payload = bodyIdx >= 0 ? JSON.parse(args[bodyIdx + 1]) : {};
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ action, payload }) + "\\n");
if (action === "DescribeTable" && payload.TableName === "orderPackages") {
  process.stdout.write("CloudBase CLI 3.9.5\\n✔ 调用成功\\n" + JSON.stringify({
    IndexNum: 20,
    Indexes: [
      { Name: "_id_", Keys: [{ Name: "_id", Direction: "1" }] },
      { Name: "_openid_1", Keys: [{ Name: "_openid", Direction: "1" }] },
      { Name: "idx_status_dispatchableAt", Keys: [{ Name: "status", Direction: "1" }, { Name: "dispatchableAt", Direction: "1" }] },
      { Name: "idx_status_dispatchableAt__id", Keys: [{ Name: "status", Direction: "1" }, { Name: "dispatchableAt", Direction: "1" }, { Name: "_id", Direction: "1" }] },
      { Name: "idx_aftersaleState_updatedAt", Keys: [{ Name: "aftersaleState", Direction: "1" }, { Name: "updatedAt", Direction: "-1" }] },
      { Name: "idx_channel_mergeKey_status", Keys: [{ Name: "channel", Direction: "1" }, { Name: "mergeKey", Direction: "1" }, { Name: "status", Direction: "1" }] },
    ],
  }));
  process.exit(0);
}
process.stdout.write("{}");
`,
      { mode: 0o755 },
    );
    const res = spawnSync(process.execPath, [ENSURE_INDEXES_SCRIPT, "--apply", "--no-sparse-unique", "--env-id", "test-env-123"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, WXTZ_TCB_BIN: fakeTcb },
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout) as { ok: boolean; droppedIndexes: number; droppedSupersededIndexes: string[]; existingIndexes: number };
    assert.equal(out.ok, true);
    assert.ok(out.droppedSupersededIndexes.includes("orderPackages.idx_status_dispatchableAt"), "must pre-drop already-superseded prefix");
    assert.ok(out.droppedSupersededIndexes.includes("orderPackages.idx_aftersaleState_updatedAt"), "must post-drop newly-superseded prefix");
    assert.ok(out.existingIndexes >= 2, "must skip already-existing indexes from DescribeTable");

    const calls = fs.readFileSync(logPath, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l) as {
      action: string;
      payload: { TableName?: string; CreateIndexes?: Array<{ IndexName?: string }>; DropIndexes?: Array<{ IndexName?: string }> };
    });
    const opCalls = calls.filter((c) => c.action === "UpdateTable" && c.payload.TableName === "orderPackages");
    const preDropIdx = opCalls.findIndex((c) => c.payload.DropIndexes?.[0]?.IndexName === "idx_status_dispatchableAt");
    const createAftersaleIdIdx = opCalls.findIndex((c) => c.payload.CreateIndexes?.[0]?.IndexName === "idx_aftersaleState_updatedAt__id");
    const postDropIdx = opCalls.findIndex((c) => c.payload.DropIndexes?.[0]?.IndexName === "idx_aftersaleState_updatedAt");
    assert.ok(preDropIdx >= 0 && createAftersaleIdIdx > preDropIdx && postDropIdx > createAftersaleIdIdx, "must drop already-superseded before create and drop newly-superseded after create");
    assert.equal(opCalls.some((c) => c.payload.CreateIndexes?.[0]?.IndexName === "idx_channel_mergeKey_status"), false, "must not re-create already-live index");
    assert.equal(opCalls.some((c) => c.payload.DropIndexes?.[0]?.IndexName === "_openid_1"), false, "must never drop system _openid_1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("release-deploy interlock blocks each failing gate before any tcb execution", async () => {
  const { releaseMod } = await loadModules();
  const daytime = Date.parse("2026-12-28T14:00:00+08:00");
  const night0130 = Date.parse("2026-12-28T01:30:00+08:00");
  const deployTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-interlock-gates-"));
  try {
    const nightRunner = makeFakeRunner();
    const rNight = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "all",
      confirmProdRelease: true,
      nowUtcMs: night0130,
      nodeBin: "node",
      tcbBin: "tcb",
      runCmd: nightRunner.runCmd,
    });
    assert.equal(rNight.ok, false);
    assert.equal(rNight.blockedAt, "release_window");
    assert.equal(nightRunner.calls.some((c) => c.cmd === "tcb"), false);

    // Positive --emergency-window-reason unblocks outside-window deploy and writes audit record
    const windowAudits: Array<Record<string, unknown>> = [];
    const nightOverrideRunner = makeFakeRunner();
    const rNightOk = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "hosting",
      confirmProdRelease: true,
      nowUtcMs: night0130,
      emergencyWindowReason: "P0 rollback fix",
      recordWindowAuditFn: (_dir, entry) => { windowAudits.push(entry); },
      checkDeployConfigExists: () => true,
      nodeBin: "node",
      tcbBin: "tcb",
      runCmd: nightOverrideRunner.runCmd,
    });
    assert.equal(rNightOk.ok, true);
    assert.equal(rNightOk.steps.some((s) => s.name === "release_window" && s.status === "emergency_override" && s.reason === "P0 rollback fix"), true);
    assert.equal(windowAudits.length, 1);
    assert.equal(windowAudits[0]?.reason, "P0 rollback fix");

    const dirty = makeFakeRunner({ "git status --porcelain": { status: 0, stdout: " M foo.ts\n" } });
    const rDirty = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "all",
      confirmProdRelease: true,
      nowUtcMs: daytime,
      nodeBin: "node",
      tcbBin: "tcb",
      runCmd: dirty.runCmd,
    });
    assert.equal(rDirty.ok, false);
    assert.equal(rDirty.blockedAt, "clean_worktree");
    assert.equal(dirty.calls.some((c) => c.cmd === "tcb"), false);

    const badEnv = makeFakeRunner({ "scripts/guard-env.mjs": { status: 1, stderr: "legacy id" } });
    const rEnv = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "all",
      confirmProdRelease: true,
      nowUtcMs: daytime,
      nodeBin: "node",
      tcbBin: "tcb",
      runCmd: badEnv.runCmd,
    });
    assert.equal(rEnv.ok, false);
    assert.equal(rEnv.blockedAt, "guard_env");
    assert.equal(badEnv.calls.some((c) => c.cmd === "tcb"), false);

    const badCi = makeFakeRunner({ "scripts/check-remote-ci.mjs": { status: 1, stderr: "ci red" } });
    const rCi = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "fn",
      confirmProdRelease: true,
      nowUtcMs: daytime,
      nodeBin: "node",
      tcbBin: "tcb",
      runCmd: badCi.runCmd,
    });
    assert.equal(rCi.ok, false);
    assert.equal(rCi.blockedAt, "check_remote_ci");
    assert.equal(badCi.calls.some((c) => c.cmd === "tcb"), false);

    const badIdx = makeFakeRunner({ "scripts/ensure-indexes.mjs --dry-run": { status: 1, stderr: "index drift" } });
    const rIdx = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "indexes",
      confirmProdRelease: true,
      nowUtcMs: daytime,
      nodeBin: "node",
      tcbBin: "tcb",
      runCmd: badIdx.runCmd,
    });
    assert.equal(rIdx.ok, false);
    assert.equal(rIdx.blockedAt, "ensure_indexes_dry_run");
    assert.equal(badIdx.calls.some((c) => c.args.includes("--apply")), false);

    const noConfirm = makeFakeRunner();
    const rNoConfirm = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "all",
      confirmProdRelease: false,
      nowUtcMs: daytime,
      nodeBin: "node",
      tcbBin: "tcb",
      runCmd: noConfirm.runCmd,
    });
    assert.equal(rNoConfirm.ok, false);
    assert.equal(rNoConfirm.blockedAt, "confirm_prod_release");
    assert.equal(rNoConfirm.executed.length, 0);
    assert.equal(noConfirm.calls.some((c) => c.cmd === "tcb"), false);
    assert.equal(noConfirm.calls.some((c) => c.args.includes("--apply")), false);

    // When authorizeRelease denies a confirmed release, blockedAt reports release_governor
    const govDenied = makeFakeRunner();
    const rGovDenied = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "all",
      confirmProdRelease: true,
      nowUtcMs: daytime,
      authorizeReleaseFn: () => ({ allowed: false, autoApproved: false, mode: "blocked_policy", reason: "policy deny" }),
      nodeBin: "node",
      tcbBin: "tcb",
      runCmd: govDenied.runCmd,
    });
    assert.equal(rGovDenied.ok, false);
    assert.equal(rGovDenied.blockedAt, "release_governor");
    assert.equal(rGovDenied.steps.at(-1)?.name, "release_governor");
    assert.equal(govDenied.calls.some((c) => c.cmd === "tcb"), false);

    const noCfg = makeFakeRunner();
    const rNoCfg = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "fn",
      confirmProdRelease: true,
      nowUtcMs: daytime,
      nodeBin: "node",
      tcbBin: "tcb",
      checkDeployConfigExists: () => false,
      runCmd: noCfg.runCmd,
    });
    assert.equal(rNoCfg.ok, false);
    assert.equal(rNoCfg.blockedAt, "prod_deploy_config");
    assert.equal(noCfg.calls.some((c) => c.cmd === "tcb"), false);
  } finally {
    fs.rmSync(deployTmp, { recursive: true, force: true });
  }
});

test("release-deploy dry-run skips clean worktree check and returns full plan without running tcb", async () => {
  const { releaseMod } = await loadModules();
  const deployTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-interlock-dry-"));
  try {
    const runner = makeFakeRunner({ "git status --porcelain": { status: 0, stdout: " M dirty.ts\n" } });
    const res = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "all",
      dryRun: true,
      nowUtcMs: Date.parse("2026-12-28T14:00:00+08:00"),
      envId: "cloud1-d8g0zdtwsc86f0ed8",
      allowUnverifiedCi: "dry-run smoke",
      nodeBin: "node",
      tcbBin: "tcb",
      runCmd: runner.runCmd,
    });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(res.executed.length, 0);
    assert.equal(res.plan.length, 8);
    assert.equal(runner.calls.some((c) => c.cmd === "git"), false);
    assert.equal(runner.calls.some((c) => c.cmd === "tcb"), false);
    const ciCall = runner.calls.find((c) => c.args[0] === "scripts/check-remote-ci.mjs");
    assert.deepEqual(ciCall?.args, ["scripts/check-remote-ci.mjs", "--allow-unverified-ci", "dry-run smoke"]);
  } finally {
    fs.rmSync(deployTmp, { recursive: true, force: true });
  }
});

test("release-deploy executes ordered indexes->fn->hosting->workstation deploy commands and honors probe hook", async () => {
  const { releaseMod } = await loadModules();
  const daytime = Date.parse("2026-12-28T14:00:00+08:00");
  const deployTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-interlock-exec-"));
  try {
    const runner = makeFakeRunner();
    const releaseMeta = { version: "1.1.0", gitSha: "abc1234000000000", releaseId: "1.1.0-abc1234" };
    const res = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "all",
      dryRun: false,
      confirmProdRelease: true,
      nowUtcMs: daytime,
      envId: "cloud1-d8g0zdtwsc86f0ed8",
      releaseMeta,
      nodeBin: "node",
      tcbBin: "tcb",
      checkDeployConfigExists: () => true,
      runCmd: runner.runCmd,
    });
    assert.equal(res.ok, true);
    assert.equal(res.executed.length, 8);
    const order = runner.calls.map((c) => `${c.cmd} ${c.args.join(" ")}`);
    assert.deepEqual(order, [
      "git status --porcelain",
      "node scripts/guard-env.mjs --release",
      "node scripts/check-remote-ci.mjs",
      "node scripts/ensure-indexes.mjs --dry-run",
      "node scripts/ensure-indexes.mjs --apply --no-sparse-unique --env-id cloud1-d8g0zdtwsc86f0ed8",
      "node scripts/link-workspaces.mjs",
      "node scripts/build-cloud.mjs",
      "node scripts/build-admin-dist.mjs",
      "tcb --config-file .local-dev/cloudbaserc.prod.deploy.json fn deploy wxtz-api --force --json",
      "tcb hosting deploy .local-dev/releases/1.1.0-abc1234/admin-release /admin/releases/1.1.0-abc1234 -e cloud1-d8g0zdtwsc86f0ed8",
      "tcb hosting deploy .local-dev/releases/1.1.0-abc1234/admin-entry /admin -e cloud1-d8g0zdtwsc86f0ed8",
      "node scripts/manage-daemons.mjs deploy-release --ref abc1234000000000 --release-id 1.1.0-abc1234",
    ]);

    // Post-fn probe explicitly forwards apiUrl for default prod env, honors env override, and omits prod apiUrl for custom env
    const probeCtxs: Array<{ phase: string; envId: string; apiUrl?: string }> = [];
    const origEndpointEnv = process.env.WXTZ_CLOUD_ENDPOINT_URL;
    try {
      delete process.env.WXTZ_CLOUD_ENDPOINT_URL;
      const rDefaultProbe = await releaseMod.runReleaseDeploy({
        rootDir: deployTmp,
        target: "fn",
        dryRun: false,
        confirmProdRelease: true,
        nowUtcMs: daytime,
        envId: DEFAULT_PROD_ENV_ID,
        releaseMeta,
        nodeBin: "node",
        tcbBin: "tcb",
        checkDeployConfigExists: () => true,
        probeFn: (ctx) => { probeCtxs.push(ctx); return { ok: true }; },
        runCmd: makeFakeRunner().runCmd,
      });
      assert.equal(rDefaultProbe.ok, true);
      assert.equal(probeCtxs[0]?.apiUrl, DEFAULT_PROD_API_URL);

      process.env.WXTZ_CLOUD_ENDPOINT_URL = "  https://override.example.com/wxtz-api  ";
      const rOverrideProbe = await releaseMod.runReleaseDeploy({
        rootDir: deployTmp,
        target: "fn",
        dryRun: false,
        confirmProdRelease: true,
        nowUtcMs: daytime,
        envId: DEFAULT_PROD_ENV_ID,
        releaseMeta,
        nodeBin: "node",
        tcbBin: "tcb",
        checkDeployConfigExists: () => true,
        probeFn: (ctx) => { probeCtxs.push(ctx); return { ok: true }; },
        runCmd: makeFakeRunner().runCmd,
      });
      assert.equal(rOverrideProbe.ok, true);
      assert.equal(probeCtxs[1]?.apiUrl, "https://override.example.com/wxtz-api");

      delete process.env.WXTZ_CLOUD_ENDPOINT_URL;
      const rCustomProbe = await releaseMod.runReleaseDeploy({
        rootDir: deployTmp,
        target: "fn",
        dryRun: false,
        confirmProdRelease: true,
        nowUtcMs: daytime,
        envId: "staging-env-123",
        releaseMeta,
        nodeBin: "node",
        tcbBin: "tcb",
        checkDeployConfigExists: () => true,
        probeFn: (ctx) => { probeCtxs.push(ctx); return { ok: true }; },
        runCmd: makeFakeRunner().runCmd,
      });
      assert.equal(rCustomProbe.ok, true);
      assert.equal(probeCtxs[2] !== undefined && "apiUrl" in probeCtxs[2], false);
    } finally {
      if (origEndpointEnv === undefined) delete process.env.WXTZ_CLOUD_ENDPOINT_URL;
      else process.env.WXTZ_CLOUD_ENDPOINT_URL = origEndpointEnv;
    }

    // Post-fn probe failure stops hosting and workstation rollout and auto-rolls back fn
    const probeRunner = makeFakeRunner();
    const rollbackCalls: Array<{ target: string; confirmRollback: boolean }> = [];
    const probeFail = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "all",
      dryRun: false,
      confirmProdRelease: true,
      nowUtcMs: daytime,
      envId: "cloud1-d8g0zdtwsc86f0ed8",
      releaseMeta,
      nodeBin: "node",
      tcbBin: "tcb",
      checkDeployConfigExists: () => true,
      afterFnDeployHook: () => ({ ok: false, error: "probe red" }),
      rollbackFn: (ctx) => {
        rollbackCalls.push({ target: ctx.target, confirmRollback: ctx.confirmRollback });
        return { ok: true };
      },
      runCmd: probeRunner.runCmd,
    });
    assert.equal(probeFail.ok, false);
    assert.equal(probeFail.blockedAt, "post_fn_probe");
    assert.equal(probeFail.rolledBack, true);
    assert.deepEqual(rollbackCalls, [{ target: "fn", confirmRollback: true }]);
    assert.equal(probeRunner.calls.some((c) => c.args.includes("hosting")), false);
    assert.equal(probeRunner.calls.some((c) => c.args.includes("deploy-release")), false);
  } finally {
    fs.rmSync(deployTmp, { recursive: true, force: true });
  }

  // Non-workstation deploy carries forward workstationReleaseId across A -> fn(B) -> workstation(C)
  const histTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ws-carry-"));
  try {
    const history: Array<Record<string, unknown>> = [];
    const archiveCalls: Array<Record<string, unknown>> = [];
    const stepMeta = [
      { target: "workstation", meta: { version: "1.1.0", gitSha: "aaa1111", releaseId: "1.1.0-aaa1111" } },
      { target: "fn", meta: { version: "1.1.0", gitSha: "bbb2222", releaseId: "1.1.0-bbb2222" } },
      { target: "workstation", meta: { version: "1.1.0", gitSha: "ccc3333", releaseId: "1.1.0-ccc3333" } },
    ];
    for (const s of stepMeta) {
      const r = await releaseMod.runReleaseDeploy({
        rootDir: histTmp,
        target: s.target,
        confirmProdRelease: true,
        nowUtcMs: daytime,
        envId: "cloud1-d8g0zdtwsc86f0ed8",
        releaseMeta: s.meta,
        nodeBin: "node",
        tcbBin: "tcb",
        checkDeployConfigExists: () => true,
        runCmd: makeFakeRunner().runCmd,
        archiveReleaseFn: (a) => { archiveCalls.push(a); },
        recordHistoryFn: (dir, entry) => {
          history.push(entry);
          fs.mkdirSync(dir, { recursive: true });
          fs.appendFileSync(path.join(dir, "history.jsonl"), `${JSON.stringify(entry)}\n`, "utf8");
        },
      });
      assert.equal(r.ok, true);
    }
    assert.equal(history[1]?.workstationReleaseId, "1.1.0-aaa1111");
    assert.equal(history[2]?.workstationPrevReleaseId, "1.1.0-aaa1111");
    assert.equal(archiveCalls[2]?.workstationPrevReleaseId, "1.1.0-aaa1111");
  } finally {
    fs.rmSync(histTmp, { recursive: true, force: true });
  }

  assert.throws(() => releaseMod.parseCliArgs(["--target", "bogus"]));
  assert.throws(() => releaseMod.parseCliArgs(["--allow-unverified-ci"]));
  assert.throws(() => releaseMod.parseCliArgs(["--emergency-window-reason"]));
  assert.throws(() => releaseMod.parseCliArgs(["--unknown-flag"]));
  assert.deepEqual(releaseMod.parseCliArgs(["--target", "hosting", "--dry-run", "--env-id", "env-1", "--emergency-window-reason", "P0 incident"]), {
    target: "hosting",
    dryRun: true,
    confirmProdRelease: false,
    envId: "env-1",
    allowUnverifiedCi: null,
    emergencyWindowReason: "P0 incident",
    help: false,
  });

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  assert.equal(pkg.scripts?.["release:deploy"], "node scripts/release-deploy.mjs");
  assert.equal(pkg.scripts?.["release:rollback"], "node scripts/release-rollback.mjs");
  assert.equal(pkg.scripts?.["daemon:deploy-release"], "node scripts/manage-daemons.mjs deploy-release");
});

test("release-rollback verifies archive SHA-256, rejects tampering, and restores cloud bundle on deploy failure", async () => {
  const { rollbackMod } = await loadModules();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-rollback-"));
  try {
    const releasesRoot = path.join(tmp, "releases");
    const cloudSrc = path.join(tmp, "cloud-src");
    const adminDist = path.join(tmp, "admin-dist");
    const liveCloud = path.join(tmp, "dist/cloud/wxtz-api");
    fs.mkdirSync(cloudSrc, { recursive: true });
    fs.writeFileSync(path.join(cloudSrc, "index.js"), "export const v = 'old';\n", "utf8");
    fs.mkdirSync(path.join(adminDist, "releases/1.1.0-aaaa111/src"), { recursive: true });
    fs.writeFileSync(path.join(adminDist, "releases/1.1.0-aaaa111/index.html"), "<html>old</html>\n", "utf8");
    fs.writeFileSync(path.join(adminDist, "releases/1.1.0-aaaa111/src/console.js"), "// old\n", "utf8");
    fs.writeFileSync(path.join(adminDist, "index.html"), "<!doctype html><script>location.replace('./releases/1.1.0-aaaa111/index.html')</script>\n", "utf8");
    fs.writeFileSync(path.join(adminDist, "release.json"), JSON.stringify({ releaseId: "1.1.0-aaaa111" }), "utf8");

    const { archiveDir } = rollbackMod.archiveReleaseArtifacts({
      rootDir: tmp,
      releaseMeta: { version: "1.1.0", gitSha: "aaaa1111111", releaseId: "1.1.0-aaaa111" },
      targets: ["fn", "hosting", "workstation"],
      envId: "cloud1-d8g0zdtwsc86f0ed8",
      workstationReleaseId: "1.1.0-aaaa111",
      adminDistDir: adminDist,
      cloudDistDir: cloudSrc,
      releasesRoot,
    });
    assert.equal(rollbackMod.verifyReleaseArchive(archiveDir).ok, true);

    // Live cloud holds newer build
    fs.mkdirSync(liveCloud, { recursive: true });
    fs.writeFileSync(path.join(liveCloud, "index.js"), "export const v = 'new';\n", "utf8");

    // Dry-run succeeds without touching liveCloud
    const dry = rollbackMod.runReleaseRollback({
      rootDir: tmp, releasesRoot, to: "1.1.0-aaaa111", target: "all", dryRun: true,
      cloudDistDir: liveCloud, adminDistDir: adminDist, nodeBin: "node", tcbBin: "tcb",
    });
    assert.equal(dry.ok, true);
    assert.equal(fs.readFileSync(path.join(liveCloud, "index.js"), "utf8"), "export const v = 'new';\n");

    // Without confirm flag -> blocked
    const noCfm = rollbackMod.runReleaseRollback({
      rootDir: tmp, releasesRoot, to: "1.1.0-aaaa111", target: "all", confirmRollback: false,
      cloudDistDir: liveCloud, adminDistDir: adminDist, nodeBin: "node", tcbBin: "tcb",
    });
    assert.equal(noCfm.ok, false);
    assert.equal(noCfm.blockedAt, "confirm_rollback");

    // tcb failure restores original liveCloud directory
    const failRunner = makeFakeRunner({ "fn deploy": { status: 1, stderr: "network error" } });
    const failedRb = rollbackMod.runReleaseRollback({
      rootDir: tmp, releasesRoot, to: "1.1.0-aaaa111", target: "fn", confirmRollback: true,
      cloudDistDir: liveCloud, adminDistDir: adminDist, nodeBin: "node", tcbBin: "tcb",
      checkDeployConfigExists: () => true, runCmd: failRunner.runCmd,
    });
    assert.equal(failedRb.ok, false);
    assert.equal(failedRb.blockedAt, "rollback_fn");
    assert.equal(fs.readFileSync(path.join(liveCloud, "index.js"), "utf8"), "export const v = 'new';\n");

    // Thrown error during rollback_fn restores original liveCloud directory
    const throwRb = rollbackMod.runReleaseRollback({
      rootDir: tmp, releasesRoot, to: "1.1.0-aaaa111", target: "fn", confirmRollback: true,
      cloudDistDir: liveCloud, adminDistDir: adminDist, nodeBin: "node", tcbBin: "tcb",
      checkDeployConfigExists: () => true,
      runCmd: () => { throw new Error("disk error"); },
    });
    assert.equal(throwRb.ok, false);
    assert.equal(throwRb.blockedAt, "rollback_fn");
    assert.equal(fs.readFileSync(path.join(liveCloud, "index.js"), "utf8"), "export const v = 'new';\n");

    // Archive missing workstation target is rejected before running plan
    rollbackMod.archiveReleaseArtifacts({
      rootDir: tmp,
      releaseMeta: { version: "1.1.0", gitSha: "ffff0000000", releaseId: "1.1.0-ffff000" },
      targets: ["fn"],
      envId: "cloud1-d8g0zdtwsc86f0ed8",
      workstationReleaseId: null,
      cloudDistDir: cloudSrc,
      releasesRoot,
    });
    const noWs = rollbackMod.runReleaseRollback({
      rootDir: tmp, releasesRoot, to: "1.1.0-ffff000", target: "workstation", confirmRollback: true,
      cloudDistDir: liveCloud, adminDistDir: adminDist, nodeBin: "node", tcbBin: "tcb",
    });
    assert.equal(noWs.ok, false);
    assert.equal(noWs.blockedAt, "archive_missing_target");

    // Successful rollback executes hosting entry -> fn -> workstation and appends release-ledger.jsonl even with custom runCmd
    const okRunner = makeFakeRunner();
    const okRb = rollbackMod.runReleaseRollback({
      rootDir: tmp, releasesRoot, to: "1.1.0-aaaa111", target: "all", confirmRollback: true,
      cloudDistDir: liveCloud, adminDistDir: adminDist, nodeBin: "node", tcbBin: "tcb",
      checkDeployConfigExists: () => true, runCmd: okRunner.runCmd,
    });
    assert.equal(okRb.ok, true);
    assert.deepEqual(okRb.executed.map((e) => e.name), ["rollback_hosting_entry", "rollback_fn", "rollback_workstation"]);
    assert.equal(fs.readFileSync(path.join(liveCloud, "index.js"), "utf8"), "export const v = 'old';\n");
    const ledgerAfterOk = fs.readFileSync(path.join(releasesRoot, "release-ledger.jsonl"), "utf8").trim().split(/\r?\n/);
    assert.equal(ledgerAfterOk.length, 1);
    assert.equal((JSON.parse(ledgerAfterOk[0] ?? "") as { kind?: string }).kind, "rollback");

    // Explicit recordLedger: false skips appending another ledger entry
    const okRbNoLedger = rollbackMod.runReleaseRollback({
      rootDir: tmp, releasesRoot, to: "1.1.0-aaaa111", target: "hosting", confirmRollback: true, recordLedger: false,
      cloudDistDir: liveCloud, adminDistDir: adminDist, nodeBin: "node", tcbBin: "tcb",
      checkDeployConfigExists: () => true, runCmd: okRunner.runCmd,
    });
    assert.equal(okRbNoLedger.ok, true);
    assert.equal(fs.readFileSync(path.join(releasesRoot, "release-ledger.jsonl"), "utf8").trim().split(/\r?\n/).length, 1);

    // Tampering with archived cloud file causes verify_archive fail-closed
    fs.writeFileSync(path.join(archiveDir, "cloud/index.js"), "export const v = 'tampered';\n", "utf8");
    const tampered = rollbackMod.runReleaseRollback({
      rootDir: tmp, releasesRoot, to: "1.1.0-aaaa111", target: "all", confirmRollback: true,
      cloudDistDir: liveCloud, adminDistDir: adminDist, nodeBin: "node", tcbBin: "tcb",
      checkDeployConfigExists: () => true, runCmd: okRunner.runCmd,
    });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.blockedAt, "verify_archive");

    // Unknown flag rejected strictly
    assert.throws(() => rollbackMod.parseRollbackCliArgs(["--bogus"]));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("manage-daemons decouples workstation plist, blocks unsafe WAL/busy switches, and atomically deploys/rolls back detached worktrees", async () => {
  const { daemonMod } = await loadModules();
  const plist = daemonMod.buildPlist(
    { key: "workstation", label: "com.wxtz.workstation", scriptRel: "packages/workstation/src/server.ts", isolatedRelease: true, env: {} },
    { workstationHome: "/tmp/ws-home", repoRoot: "/tmp/dev-repo", nodeBin: "/usr/bin/node", logDir: "/tmp/ws-home/logs" },
  );
  assert.match(plist, /<key>WorkingDirectory<\/key><string>\/tmp\/ws-home\/current<\/string>/);
  assert.match(plist, /--env-file-if-exists=\/tmp\/ws-home\/\.env\.local/);
  assert.equal(plist.includes("/tmp/dev-repo"), false);

  assert.equal(daemonMod.evaluateWorkstationDrainSafety({ walEntries: [{ status: "submitting" }] }).ok, false);
  assert.equal(daemonMod.evaluateWorkstationDrainSafety({ walEntries: [{ status: "pending_waybill_upload" }] }).ok, false);
  assert.equal(daemonMod.evaluateWorkstationDrainSafety({ walError: "corrupt json" }).ok, false);
  assert.equal(daemonMod.evaluateWorkstationDrainSafety({ statusPayload: { running: true }, walEntries: [] }).ok, false);
  assert.equal(daemonMod.evaluateWorkstationDrainSafety({ statusPayload: { running: false, queue: { counts: { running: 1 } } }, walEntries: [] }).ok, false);
  assert.equal(daemonMod.evaluateWorkstationDrainSafety({ statusPayload: { running: false, dispatchWalStuck: [{ weaverId: "w1" }] }, walEntries: [] }).ok, false);
  assert.equal(daemonMod.evaluateWorkstationDrainSafety({ statusHttpOk: false, allowOffline: false, walEntries: [] }).ok, false);
  assert.equal(daemonMod.evaluateWorkstationDrainSafety({ statusPayload: { running: false, queue: { counts: { running: 0 } } }, walEntries: [{ status: "submitted" }] }).ok, true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ws-release-"));
  try {
    const repo = path.join(tmp, "repo");
    const wsHome = path.join(tmp, "ws-home");
    fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(repo, "packages/shared"), { recursive: true });
    fs.mkdirSync(path.join(repo, "packages/workstation"), { recursive: true });
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ version: "1.1.0" }), "utf8");
    fs.copyFileSync(path.join(ROOT, "scripts/link-workspaces.mjs"), path.join(repo, "scripts/link-workspaces.mjs"));
    fs.writeFileSync(path.join(repo, "packages/shared/package.json"), JSON.stringify({ name: "@wxtz/shared" }), "utf8");
    fs.writeFileSync(path.join(repo, "packages/workstation/package.json"), JSON.stringify({ name: "@wxtz/workstation" }), "utf8");
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "v1"], { cwd: repo, stdio: "ignore" });
    const sha1 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

    fs.writeFileSync(path.join(repo, "packages/workstation/marker.txt"), "v2\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "v2"], { cwd: repo, stdio: "ignore" });
    const sha2 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

    const idleFetch = async () => ({ ok: true, json: async () => ({ running: false, queue: { counts: { running: 0 } } }) });
    const walPath = path.join(wsHome, "workstation-state.json.dispatch-wal.json");
    fs.mkdirSync(wsHome, { recursive: true });
    fs.writeFileSync(walPath, "[]", "utf8");

    const d1 = await daemonMod.deployWorkstationRelease({
      repoRoot: repo, workstationHome: wsHome, ref: sha1, walPath, fetchFn: idleFetch, skipRestart: true,
    });
    assert.equal(d1.ok, true);
    assert.equal(fs.realpathSync(path.join(wsHome, "current")), fs.realpathSync(d1.releaseDir));

    // Pending WAL blocks second deploy
    fs.writeFileSync(walPath, JSON.stringify([{ status: "submitting", weaverId: "w1", targetOrderIds: ["o1"] }]), "utf8");
    await assert.rejects(
      () => daemonMod.deployWorkstationRelease({ repoRoot: repo, workstationHome: wsHome, ref: sha2, walPath, fetchFn: idleFetch, skipRestart: true }),
      /WORKSTATION_NOT_DRAINED/,
    );
    assert.equal(fs.realpathSync(path.join(wsHome, "current")), fs.realpathSync(d1.releaseDir));

    // Clear WAL -> timeout fetch fails closed -> deploy v2 -> bare rollback uses previous once and refuses toggle back to R2
    fs.writeFileSync(walPath, "[]", "utf8");
    const timeoutFetch = async () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); };
    await assert.rejects(
      () => daemonMod.deployWorkstationRelease({ repoRoot: repo, workstationHome: wsHome, ref: sha2, walPath, fetchFn: timeoutFetch, skipRestart: true }),
      /WORKSTATION_NOT_DRAINED/,
    );
    const d2 = await daemonMod.deployWorkstationRelease({
      repoRoot: repo, workstationHome: wsHome, ref: sha2, walPath, fetchFn: idleFetch, skipRestart: true,
    });
    assert.equal(fs.realpathSync(path.join(wsHome, "current")), fs.realpathSync(d2.releaseDir));
    const rb = await daemonMod.rollbackWorkstationRelease({
      workstationHome: wsHome, walPath, fetchFn: idleFetch, skipRestart: true,
    });
    assert.equal(rb.releaseId, d1.releaseId);
    assert.equal(fs.realpathSync(path.join(wsHome, "current")), fs.realpathSync(d1.releaseDir));
    await assert.rejects(
      () => daemonMod.rollbackWorkstationRelease({ workstationHome: wsHome, walPath, fetchFn: idleFetch, skipRestart: true }),
      /previous/,
    );
    for (const badArgs of [["deploy-release", "--keep", "abc"], ["deploy-release", "--keep", "-1"], ["deploy-release", "--keep", "--dry-run"]]) {
      const cli = spawnSync(process.execPath, [DAEMON_SCRIPT, ...badArgs], { encoding: "utf8" });
      assert.notEqual(cli.status, 0);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BP10-10: release-governor enforces anti-inflation <= 0.5% budget, 19->20 / 49->50 ladder, human_red_line lock, and single-incident Stage 0 reset", async () => {
  const { governorMod, releaseMod, rollbackMod } = await loadModules();
  const baseMs = Date.parse("2026-10-01T12:00:00+08:00");
  const makePromo = (i: number, extra: Record<string, unknown> = {}) => ({
    kind: "promotion",
    releaseId: `1.1.0-p${String(i).padStart(4, "0")}`,
    targets: ["fn"],
    artifactChanged: true,
    timestamp: new Date(baseMs + i * 3600_000).toISOString(),
    ...extra,
  });

  // 1) Anti-inflation: docs/test, flever_blocked, and indexes-only do NOT count in denominator
  const noiseEntries = [
    ...Array.from({ length: 10 }, (_, i) => makePromo(i, { pureDocsOrTest: true })),
    ...Array.from({ length: 5 }, (_, i) => ({ kind: "flever_blocked", summary: "drift", timestamp: new Date(baseMs + i * 1000).toISOString() })),
    makePromo(99, { fleverBlocked: true }),
    makePromo(100, { targets: ["indexes"], artifactChanged: false }),
  ];
  const onlyNoise = governorMod.evaluateReleaseGovernor(noiseEntries);
  assert.equal(onlyNoise.stage, 0);
  assert.equal(onlyNoise.prodArtifactPromotions, 0);
  assert.equal(onlyNoise.excludedDocsOrTestCount, 10);
  assert.equal(onlyNoise.excludedFleverBlockedCount, 6);
  assert.equal(onlyNoise.excludedNonArtifactCount, 1);

  // 2) Promotion ladder boundaries: 19 -> Stage 0, 20 -> Stage 1, 49 -> Stage 1, 50 -> Stage 2
  const p19 = Array.from({ length: 19 }, (_, i) => makePromo(i + 1));
  const e19 = governorMod.evaluateReleaseGovernor([...noiseEntries, ...p19]);
  assert.equal(e19.prodArtifactPromotions, 19);
  assert.equal(e19.stage, 0);

  const p20 = [...p19, makePromo(20)];
  const e20 = governorMod.evaluateReleaseGovernor(p20);
  assert.equal(e20.prodArtifactPromotions, 20);
  assert.equal(e20.stage, 1);

  const p49 = Array.from({ length: 49 }, (_, i) => makePromo(i + 1));
  assert.equal(governorMod.evaluateReleaseGovernor(p49).stage, 1);

  const p50 = Array.from({ length: 50 }, (_, i) => makePromo(i + 1));
  const e50 = governorMod.evaluateReleaseGovernor(p50);
  assert.equal(e50.prodArtifactPromotions, 50);
  assert.equal(e50.stage, 2);
  assert.equal(e50.withinBudget, true);

  // 3) Single rollback drops Stage 2 IMMEDIATELY back to Stage 0 and requires BP10-09 recovery fix
  const withRollback = [
    ...p50,
    { kind: "rollback", releaseId: "1.1.0-p0050", target: "fn", timestamp: new Date(baseMs + 51 * 3600_000).toISOString() },
  ];
  const afterRb = governorMod.evaluateReleaseGovernor(withRollback);
  assert.equal(afterRb.stage, 0);
  assert.equal(afterRb.consecutiveCleanPromotions, 0);
  assert.equal(afterRb.breakerActive, true);
  assert.equal(afterRb.recoveryFixRequired, true);
  assert.equal(afterRb.prodRollbacks, 1);

  // Even 20 more clean promos stay at Stage 0 WITHOUT recovery_fix
  const afterRbNoFix20 = governorMod.evaluateReleaseGovernor([
    ...withRollback,
    ...Array.from({ length: 20 }, (_, i) => makePromo(60 + i)),
  ]);
  assert.equal(afterRbNoFix20.stage, 0);
  assert.equal(afterRbNoFix20.recoveryFixRequired, true);

  // WITH BP10-09 recovery_fix + 20 clean promos -> Stage 1 (still not Stage 2 while rate > 0.5%)
  const withRecovery = [
    ...withRollback,
    { kind: "recovery_fix", prNumber: 201, fixFeedbackVerified: true, timestamp: new Date(baseMs + 52 * 3600_000).toISOString() },
  ];
  const afterFix20 = governorMod.evaluateReleaseGovernor([
    ...withRecovery,
    ...Array.from({ length: 20 }, (_, i) => makePromo(60 + i)),
  ]);
  assert.equal(afterFix20.stage, 1);
  assert.equal(afterFix20.recoveryFixRequired, false);

  // 1 rollback in 100 total promotions (1.0% > 0.5%) stays Stage 1; 1 in 200 (0.5% <= 0.5%) returns to Stage 2
  const afterFix50 = governorMod.evaluateReleaseGovernor([
    ...withRecovery,
    ...Array.from({ length: 50 }, (_, i) => makePromo(60 + i)),
  ]);
  assert.equal(afterFix50.stage, 1);
  assert.equal(afterFix50.withinBudget, false);
  const afterFix150 = governorMod.evaluateReleaseGovernor([
    ...withRecovery,
    ...Array.from({ length: 150 }, (_, i) => makePromo(60 + i)),
  ]);
  assert.equal(afterFix150.prodArtifactPromotions, 200);
  assert.equal(afterFix150.incidentOrRollbackRate, 0.005);
  assert.equal(afterFix150.stage, 2);

  // 4) 72h escaped incident counts & resets Stage 2 -> Stage 0; >72h incident is ignored
  const outOfWin = governorMod.evaluateReleaseGovernor([
    ...p50,
    { kind: "escaped_incident", category: "cron_missed_twice", timestamp: new Date(baseMs + (50 + 73) * 3600_000).toISOString() },
  ]);
  assert.equal(outOfWin.stage, 2);
  assert.equal(outOfWin.escapedProdIncidents, 0);
  assert.equal(outOfWin.ignoredOutOfWindowIncidentsCount, 1);

  const inWin = governorMod.evaluateReleaseGovernor([
    ...p50,
    { kind: "escaped_incident", category: "ledger_mismatch", timestamp: new Date(baseMs + (50 + 12) * 3600_000).toISOString() },
  ]);
  assert.equal(inWin.stage, 0);
  assert.equal(inWin.escapedProdIncidents, 1);
  assert.equal(inWin.breakerActive, true);

  // 5) Risk classification & permanent human_red_line lock
  assert.equal(governorMod.classifyReleaseRisk(["docs/10-foo.md", "packages/cloud/src/__tests__/a.test.ts"]).pureDocsOrTest, true);
  assert.equal(governorMod.classifyReleaseRisk(["packages/admin/src/styles.css", "packages/admin/src/views/home.js"], ["hosting"]).riskClass, "low_static");
  assert.equal(governorMod.classifyReleaseRisk(["packages/cloud/src/services/dispatch.ts"], ["fn"]).riskClass, "routine_service");
  assert.equal(governorMod.classifyReleaseRisk(["packages/cloud/src/kit/ledger.ts"], ["fn"]).touchesLedger, true);
  assert.equal(governorMod.classifyReleaseRisk(["packages/mp-weaver/pages/index.ts"]).riskClass, "human_red_line");
  assert.equal(governorMod.classifyReleaseRisk(["packages/cloud/src/services/supplyAndPayout.ts"]).riskClass, "human_red_line");
  assert.equal(governorMod.classifyReleaseRisk([".env.prod"]).riskClass, "human_red_line");
  assert.equal(governorMod.classifyReleaseRisk(["packages/admin/src/styles.css"], ["mp-weaver"]).riskClass, "human_red_line");
  // Fail-closed: null or empty changedFiles MUST classify as human_red_line + touchesLedger
  const nullRisk = governorMod.classifyReleaseRisk(null, ["fn"]);
  assert.equal(nullRisk.riskClass, "human_red_line");
  assert.equal(nullRisk.touchesLedger, true);
  assert.equal(nullRisk.unknownDiff, true);
  const emptyRisk = governorMod.classifyReleaseRisk([], ["fn"]);
  assert.equal(emptyRisk.riskClass, "human_red_line");
  assert.equal(emptyRisk.touchesLedger, true);
  assert.equal(governorMod.getGitChangedFiles(ROOT, "HEAD", "HEAD"), null);
  assert.equal(governorMod.getGitChangedFiles(ROOT, "nonexistent-ref-bp10-10", "HEAD"), null);

  assert.equal(governorMod.authorizeRelease({ evaluation: e50, riskClass: "human_red_line", touchesLedger: false, insideWindow: true, confirmProdRelease: false }).allowed, false);
  assert.equal(governorMod.authorizeRelease({ evaluation: e50, riskClass: "human_red_line", touchesLedger: false, insideWindow: true, confirmProdRelease: true }).allowed, true);
  assert.equal(governorMod.authorizeRelease({ evaluation: e20, riskClass: "routine_service", touchesLedger: true, insideWindow: true, confirmProdRelease: false }).allowed, false);
  assert.equal(governorMod.authorizeRelease({ evaluation: e20, riskClass: "routine_service", touchesLedger: false, insideWindow: true, confirmProdRelease: false }).autoApproved, true);
  assert.equal(governorMod.authorizeRelease({ evaluation: e50, riskClass: "routine_service", touchesLedger: true, insideWindow: true, confirmProdRelease: false }).autoApproved, true);
  assert.equal(governorMod.authorizeRelease({ evaluation: e50, riskClass: "low_static", touchesLedger: false, insideWindow: false, confirmProdRelease: false }).allowed, false);

  // 6) release-deploy integration: Stage 1 auto-approves non-ledger daytime deploy, blocks human_red_line, records auto-rollback in ledger
  const daytime = Date.parse("2026-12-28T14:00:00+08:00");
  const govDeployTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-gov-deploy-"));
  try {
    const recorded: Array<Record<string, unknown>> = [];
    const autoOk = await releaseMod.runReleaseDeploy({
      rootDir: govDeployTmp,
      target: "hosting",
      confirmProdRelease: false,
      nowUtcMs: daytime,
      changedFiles: ["packages/admin/src/styles.css"],
      readLedgerFn: () => p20,
      recordLedgerFn: (_dir, entry) => { recorded.push(entry); },
      checkDeployConfigExists: () => true,
      runCmd: makeFakeRunner().runCmd,
    });
    assert.equal(autoOk.ok, true);
    assert.equal(autoOk.autoApproved, true);
    assert.equal(recorded.at(-1)?.kind, "promotion");

    const redBlocked = await releaseMod.runReleaseDeploy({
      rootDir: govDeployTmp,
      target: "fn",
      confirmProdRelease: false,
      nowUtcMs: daytime,
      changedFiles: ["packages/cloud/src/services/supplyAndPayout.ts"],
      readLedgerFn: () => p50,
      checkDeployConfigExists: () => true,
      runCmd: makeFakeRunner().runCmd,
    });
    assert.equal(redBlocked.ok, false);
    assert.equal(redBlocked.blockedAt, "confirm_prod_release");
    assert.match(redBlocked.error ?? "", /human_red_line/);

    const rbLedger: Array<Record<string, unknown>> = [];
    const probeRb = await releaseMod.runReleaseDeploy({
      rootDir: govDeployTmp,
      target: "fn",
      confirmProdRelease: true,
      nowUtcMs: daytime,
      changedFiles: ["packages/cloud/src/services/dispatch.ts"],
      readLedgerFn: () => p50,
      recordLedgerFn: (_dir, entry) => { rbLedger.push(entry); },
      probeFn: async () => ({ ok: false, error: "500" }),
      rollbackFn: async () => ({ ok: true }),
      checkDeployConfigExists: () => true,
      runCmd: makeFakeRunner().runCmd,
    });
    assert.equal(probeRb.ok, false);
    assert.equal(probeRb.rolledBack, true);
    assert.equal(rbLedger.some((e) => e.kind === "rollback" && e.status === "succeeded" && e.rolledBack === true), true);

    // Failed auto-rollback still records rollback outcome truthfully and coerces Error reason
    const failedRbLedger: Array<Record<string, unknown>> = [];
    const probeRbFail = await releaseMod.runReleaseDeploy({
      rootDir: govDeployTmp,
      target: "fn",
      confirmProdRelease: true,
      nowUtcMs: daytime,
      changedFiles: ["packages/cloud/src/services/dispatch.ts"],
      readLedgerFn: () => p50,
      recordLedgerFn: (_dir, entry) => { failedRbLedger.push(entry); },
      probeFn: async () => ({ ok: false, error: new Error("probe boom") as unknown as string }),
      rollbackFn: async () => ({ ok: false, error: "tcb down" }),
      checkDeployConfigExists: () => true,
      runCmd: makeFakeRunner().runCmd,
    });
    assert.equal(probeRbFail.ok, false);
    assert.equal(probeRbFail.rolledBack, false);
    assert.equal(failedRbLedger[0]?.status, "failed");
    assert.equal(failedRbLedger[0]?.rolledBack, false);
    assert.equal(failedRbLedger[0]?.reason, "probe boom");
  } finally {
    fs.rmSync(govDeployTmp, { recursive: true, force: true });
  }

  // 7) release-rollback writes rollback entry to release-ledger.jsonl
  const rbTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-gov-rb-"));
  try {
    const releasesRoot = path.join(rbTmp, "releases");
    const cloudSrc = path.join(rbTmp, "cloud-src");
    fs.mkdirSync(cloudSrc, { recursive: true });
    fs.writeFileSync(path.join(cloudSrc, "index.js"), "export const v = 1;\n", "utf8");
    rollbackMod.archiveReleaseArtifacts({
      rootDir: rbTmp,
      releaseMeta: { version: "1.1.0", gitSha: "abc1234", releaseId: "1.1.0-abc1234" },
      targets: ["fn"],
      envId: "cloud1-d8g0zdtwsc86f0ed8",
      cloudDistDir: cloudSrc,
      releasesRoot,
    });
    const rbOk = rollbackMod.runReleaseRollback({
      rootDir: rbTmp,
      releasesRoot,
      to: "1.1.0-abc1234",
      target: "fn",
      confirmRollback: true,
      cloudDistDir: path.join(rbTmp, "dist/cloud/wxtz-api"),
      checkDeployConfigExists: () => true,
      runCmd: makeFakeRunner().runCmd,
      recordLedgerFn: (dir, entry) => {
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(path.join(dir, "release-ledger.jsonl"), `${JSON.stringify(entry)}\n`, "utf8");
      },
    });
    assert.equal(rbOk.ok, true);
    const ledgerLines = fs.readFileSync(path.join(releasesRoot, "release-ledger.jsonl"), "utf8").trim().split(/\r?\n/);
    assert.equal(JSON.parse(ledgerLines[0] ?? "").kind, "rollback");
  } finally {
    fs.rmSync(rbTmp, { recursive: true, force: true });
  }

  // 8) Health check detector & CLI strict parsing
  const hcIncidents = governorMod.detectIncidentsFromHealthCheck({
    data: { checks: { ledgerReconcile: { status: "red", summary: "diff 100" }, cloudCrons: { status: "green" } } },
  });
  assert.equal(hcIncidents.length, 1);
  assert.equal(hcIncidents[0]?.category, "ledger_mismatch");

  // Green privacyGuard must not mask red blindPrivacy summary
  const privIncidents = governorMod.detectIncidentsFromHealthCheck({
    data: { checks: { privacyGuard: { status: "green", summary: "ok" }, blindPrivacy: { status: "red", summary: "pii leak detected" } } },
  });
  assert.equal(privIncidents.length, 1);
  assert.equal(privIncidents[0]?.category, "blind_privacy_alert");
  assert.equal(privIncidents[0]?.summary, "pii leak detected");

  const cliOk = spawnSync(process.execPath, [GOVERNOR_SCRIPT, "--status", "--dry-run"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(cliOk.status, 0, cliOk.stderr);
  assert.equal(JSON.parse(cliOk.stdout).ok, true);
  assert.throws(() => governorMod.parseGovernorCliArgs(["--unknown-flag"]));
});

test("BP12-A2: manage-daemons validates .wxtz-release-ready and prunes on rmSync fallback; release-rollback records rollback-partial and handles errors structurally", async () => {
  const { daemonMod, rollbackMod } = await loadModules();
  const extendedDaemon = daemonMod as DaemonModule & {
    RELEASE_READY_MARKER: string;
    isWorkstationReleaseReady: (dir: string) => boolean;
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp12-a2-"));
  try {
    const repo = path.join(tmp, "repo");
    const wsHome = path.join(tmp, "ws-home");
    fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(repo, "packages/shared"), { recursive: true });
    fs.mkdirSync(path.join(repo, "packages/workstation"), { recursive: true });
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ version: "1.1.0" }), "utf8");
    fs.copyFileSync(path.join(ROOT, "scripts/link-workspaces.mjs"), path.join(repo, "scripts/link-workspaces.mjs"));
    fs.writeFileSync(path.join(repo, "packages/shared/package.json"), JSON.stringify({ name: "@wxtz/shared" }), "utf8");
    fs.writeFileSync(path.join(repo, "packages/workstation/package.json"), JSON.stringify({ name: "@wxtz/workstation" }), "utf8");
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "v1"], { cwd: repo, stdio: "ignore" });
    const sha1 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(repo, "packages/workstation/marker.txt"), "v2\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "v2"], { cwd: repo, stdio: "ignore" });
    const sha2 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

    const idleFetch = async () => ({ ok: true, json: async () => ({ running: false, queue: { counts: { running: 0 } } }) });
    const walPath = path.join(wsHome, "workstation-state.json.dispatch-wal.json");
    fs.mkdirSync(wsHome, { recursive: true });
    fs.writeFileSync(walPath, "[]", "utf8");

    const d1 = await extendedDaemon.deployWorkstationRelease({
      repoRoot: repo, workstationHome: wsHome, ref: sha1, walPath, fetchFn: idleFetch, skipRestart: true,
    });
    assert.equal(fs.existsSync(path.join(d1.releaseDir, extendedDaemon.RELEASE_READY_MARKER)), true);
    assert.equal(extendedDaemon.isWorkstationReleaseReady(d1.releaseDir), true);

    // Removing readiness marker forces rebuild on next deploy
    fs.unlinkSync(path.join(d1.releaseDir, extendedDaemon.RELEASE_READY_MARKER));
    assert.equal(extendedDaemon.isWorkstationReleaseReady(d1.releaseDir), false);
    const d1Repaired = await extendedDaemon.deployWorkstationRelease({
      repoRoot: repo, workstationHome: wsHome, ref: sha1, walPath, fetchFn: idleFetch, skipRestart: true,
    });
    assert.equal(fs.existsSync(path.join(d1Repaired.releaseDir, extendedDaemon.RELEASE_READY_MARKER)), true);
    assert.equal(extendedDaemon.isWorkstationReleaseReady(d1Repaired.releaseDir), true);

    // Prune fallback after rmSync invokes git worktree prune
    fs.mkdirSync(path.join(wsHome, "releases/stale-old-1"), { recursive: true });
    fs.mkdirSync(path.join(wsHome, "releases/stale-old-2"), { recursive: true });
    const seenCmds: string[] = [];
    await extendedDaemon.deployWorkstationRelease({
      repoRoot: repo,
      workstationHome: wsHome,
      ref: sha2,
      keep: 2,
      walPath,
      fetchFn: idleFetch,
      skipRestart: true,
      runCmd: (cmd: string, args: string[], cwd: string) => {
        seenCmds.push([cmd, ...args].join(" "));
        if (args[0] === "worktree" && args[1] === "remove") {
          throw new Error("simulated remove failure");
        }
        if (args[0] === "worktree" && args[1] === "prune") {
          return "";
        }
        return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      },
    });
    assert.ok(seenCmds.some((c) => c === "git worktree prune"), `expected git worktree prune fallback, got ${JSON.stringify(seenCmds)}`);

    // Rollback tests: missing admin-entry/release.json, rollback-partial, thrown non-fn runCmd, and history error
    const releasesRoot = path.join(tmp, "releases");
    const cloudSrc = path.join(tmp, "cloud-src");
    const adminDist = path.join(tmp, "admin-dist");
    const liveCloud = path.join(tmp, "dist/cloud/wxtz-api");
    fs.mkdirSync(cloudSrc, { recursive: true });
    fs.writeFileSync(path.join(cloudSrc, "index.js"), "export const v = 'old';\n", "utf8");
    fs.mkdirSync(path.join(adminDist, "releases/1.1.0-aaaa111"), { recursive: true });
    fs.writeFileSync(path.join(adminDist, "releases/1.1.0-aaaa111/index.html"), "<html>old</html>\n", "utf8");
    fs.writeFileSync(path.join(adminDist, "index.html"), "<script>1</script>\n", "utf8");
    fs.writeFileSync(path.join(adminDist, "release.json"), JSON.stringify({ releaseId: "1.1.0-aaaa111" }), "utf8");

    const { archiveDir } = rollbackMod.archiveReleaseArtifacts({
      rootDir: tmp,
      releaseMeta: { version: "1.1.0", gitSha: "aaaa1111111", releaseId: "1.1.0-aaaa111" },
      targets: ["fn", "hosting", "workstation"],
      envId: "cloud1-d8g0zdtwsc86f0ed8",
      workstationReleaseId: "1.1.0-aaaa111",
      adminDistDir: adminDist,
      cloudDistDir: cloudSrc,
      releasesRoot,
    });

    // Multi-target failure after hosting succeeds writes kind: "rollback-partial" and returns structured executed array
    const partialFail = rollbackMod.runReleaseRollback({
      rootDir: tmp,
      releasesRoot,
      to: "1.1.0-aaaa111",
      target: "all",
      confirmRollback: true,
      cloudDistDir: liveCloud,
      adminDistDir: adminDist,
      checkDeployConfigExists: () => true,
      runCmd: makeFakeRunner({ "fn deploy": { status: 1, stderr: "fn down" } }).runCmd,
    });
    assert.equal(partialFail.ok, false);
    assert.equal(partialFail.blockedAt, "rollback_fn");
    assert.deepEqual(partialFail.executed.map((e) => e.name), ["rollback_hosting_entry", "rollback_fn"]);
    const histLines = fs.readFileSync(path.join(releasesRoot, "history.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(histLines.length, 1);
    assert.equal(histLines[0]?.kind, "rollback-partial");
    assert.deepEqual(histLines[0]?.executedSteps, ["rollback_hosting_entry"]);
    assert.equal(histLines[0]?.failedStep, "rollback_fn");
    const extRollback = rollbackMod as RollbackModule & {
      selectRollbackReleaseId: (opts: { releasesRoot: string; requestedTo?: string | null; history?: Array<Record<string, unknown>> }) => string | null;
    };
    assert.equal(
      extRollback.selectRollbackReleaseId({
        releasesRoot,
        history: [
          { kind: "promotion", releaseId: "1.1.0-aaaa111" },
          { kind: "promotion", releaseId: "1.1.0-nojson", previousReleaseId: "1.1.0-aaaa111" },
          ...histLines,
        ],
      }),
      "1.1.0-aaaa111",
    );

    // Non-fn thrown runCmd returns structured failure instead of throwing
    const nonFnThrow = rollbackMod.runReleaseRollback({
      rootDir: tmp,
      releasesRoot,
      to: "1.1.0-aaaa111",
      target: "hosting",
      confirmRollback: true,
      adminDistDir: adminDist,
      runCmd: () => { throw new Error("tcb exploded"); },
    });
    assert.equal(nonFnThrow.ok, false);
    assert.equal(nonFnThrow.blockedAt, "rollback_hosting_entry");
    assert.match(nonFnThrow.error ?? "", /tcb exploded/);

    // Missing admin-entry/release.json (with matching manifest) is rejected by precheck
    const noRelJsonDir = path.join(releasesRoot, "1.1.0-nojson");
    fs.cpSync(archiveDir, noRelJsonDir, { recursive: true });
    fs.unlinkSync(path.join(noRelJsonDir, "admin-entry/release.json"));
    const mPath = path.join(noRelJsonDir, "manifest.json");
    const mJson = JSON.parse(fs.readFileSync(mPath, "utf8")) as { files: Record<string, string> };
    delete mJson.files["admin-entry/release.json"];
    fs.writeFileSync(mPath, JSON.stringify(mJson, null, 2), "utf8");
    const missingRelJson = rollbackMod.runReleaseRollback({
      rootDir: tmp,
      releasesRoot,
      to: "1.1.0-nojson",
      target: "hosting",
      confirmRollback: true,
      adminDistDir: adminDist,
      runCmd: makeFakeRunner().runCmd,
    });
    assert.equal(missingRelJson.ok, false);
    assert.equal(missingRelJson.blockedAt, "archive_missing_target");

    // appendReleaseHistory failure returns structured error instead of throwing
    const histBlockRoot = path.join(tmp, "releases-hist-dir");
    fs.mkdirSync(path.join(histBlockRoot, "history.jsonl"), { recursive: true });
    fs.cpSync(archiveDir, path.join(histBlockRoot, "1.1.0-aaaa111"), { recursive: true });
    const histFail = rollbackMod.runReleaseRollback({
      rootDir: tmp,
      releasesRoot: histBlockRoot,
      to: "1.1.0-aaaa111",
      target: "hosting",
      confirmRollback: true,
      adminDistDir: adminDist,
      runCmd: makeFakeRunner().runCmd,
    });
    assert.equal(histFail.ok, false);
    assert.equal(histFail.blockedAt, "append_release_history");
    assert.equal(histFail.executed.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

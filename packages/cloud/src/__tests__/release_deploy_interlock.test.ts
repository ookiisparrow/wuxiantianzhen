import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const RELEASE_SCRIPT = path.join(ROOT, "scripts/release-deploy.mjs");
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
  steps: Array<{ name: string; status: string; exitCode?: number }>;
  plan: Array<{ name: string; target: string; cmd: string; args: string[]; mutatesCloud: boolean }>;
  executed: Array<{ name: string; cmd: string; args: string[]; status: number }>;
  error?: string;
};

type ReleaseDeployModule = {
  parseCliArgs: (argv: string[]) => {
    target: string;
    dryRun: boolean;
    confirmProdRelease: boolean;
    envId: string;
    allowUnverifiedCi: string | null;
    help: boolean;
  };
  runReleaseDeploy: (opts: {
    rootDir?: string;
    target?: string;
    dryRun?: boolean;
    confirmProdRelease?: boolean;
    envId?: string;
    allowUnverifiedCi?: string | null;
    nodeBin?: string;
    tcbBin?: string;
    checkDeployConfigExists?: (dir: string) => boolean;
    runCmd?: (cmd: string, args: string[], ctx: { cwd: string }) => CmdResult;
  }) => ReleaseDeployResult;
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
  const remoteCiMod = (await import(pathToFileURL(CHECK_CI_SCRIPT).href)) as RemoteCiModule;
  return { releaseMod, remoteCiMod };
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

test("release-deploy interlock blocks each failing gate before any tcb execution", async () => {
  const { releaseMod } = await loadModules();

  const dirty = makeFakeRunner({ "git status --porcelain": { status: 0, stdout: " M foo.ts\n" } });
  const rDirty = releaseMod.runReleaseDeploy({
    rootDir: ROOT,
    target: "all",
    confirmProdRelease: true,
    nodeBin: "node",
    tcbBin: "tcb",
    runCmd: dirty.runCmd,
  });
  assert.equal(rDirty.ok, false);
  assert.equal(rDirty.blockedAt, "clean_worktree");
  assert.equal(dirty.calls.some((c) => c.cmd === "tcb"), false);

  const badEnv = makeFakeRunner({ "scripts/guard-env.mjs": { status: 1, stderr: "legacy id" } });
  const rEnv = releaseMod.runReleaseDeploy({
    rootDir: ROOT,
    target: "all",
    confirmProdRelease: true,
    nodeBin: "node",
    tcbBin: "tcb",
    runCmd: badEnv.runCmd,
  });
  assert.equal(rEnv.ok, false);
  assert.equal(rEnv.blockedAt, "guard_env");
  assert.equal(badEnv.calls.some((c) => c.cmd === "tcb"), false);

  const badCi = makeFakeRunner({ "scripts/check-remote-ci.mjs": { status: 1, stderr: "ci red" } });
  const rCi = releaseMod.runReleaseDeploy({
    rootDir: ROOT,
    target: "fn",
    confirmProdRelease: true,
    nodeBin: "node",
    tcbBin: "tcb",
    runCmd: badCi.runCmd,
  });
  assert.equal(rCi.ok, false);
  assert.equal(rCi.blockedAt, "check_remote_ci");
  assert.equal(badCi.calls.some((c) => c.cmd === "tcb"), false);

  const badIdx = makeFakeRunner({ "scripts/ensure-indexes.mjs --dry-run": { status: 1, stderr: "index drift" } });
  const rIdx = releaseMod.runReleaseDeploy({
    rootDir: ROOT,
    target: "indexes",
    confirmProdRelease: true,
    nodeBin: "node",
    tcbBin: "tcb",
    runCmd: badIdx.runCmd,
  });
  assert.equal(rIdx.ok, false);
  assert.equal(rIdx.blockedAt, "ensure_indexes_dry_run");
  assert.equal(badIdx.calls.some((c) => c.args.includes("--apply")), false);

  const noConfirm = makeFakeRunner();
  const rNoConfirm = releaseMod.runReleaseDeploy({
    rootDir: ROOT,
    target: "all",
    confirmProdRelease: false,
    nodeBin: "node",
    tcbBin: "tcb",
    runCmd: noConfirm.runCmd,
  });
  assert.equal(rNoConfirm.ok, false);
  assert.equal(rNoConfirm.blockedAt, "confirm_prod_release");
  assert.equal(rNoConfirm.executed.length, 0);
  assert.equal(noConfirm.calls.some((c) => c.cmd === "tcb"), false);
  assert.equal(noConfirm.calls.some((c) => c.args.includes("--apply")), false);

  const noCfg = makeFakeRunner();
  const rNoCfg = releaseMod.runReleaseDeploy({
    rootDir: ROOT,
    target: "fn",
    confirmProdRelease: true,
    nodeBin: "node",
    tcbBin: "tcb",
    checkDeployConfigExists: () => false,
    runCmd: noCfg.runCmd,
  });
  assert.equal(rNoCfg.ok, false);
  assert.equal(rNoCfg.blockedAt, "prod_deploy_config");
  assert.equal(noCfg.calls.some((c) => c.cmd === "tcb"), false);
});

test("release-deploy dry-run skips clean worktree check and returns full plan without running tcb", async () => {
  const { releaseMod } = await loadModules();
  const runner = makeFakeRunner({ "git status --porcelain": { status: 0, stdout: " M dirty.ts\n" } });
  const res = releaseMod.runReleaseDeploy({
    rootDir: ROOT,
    target: "all",
    dryRun: true,
    envId: "cloud1-d8g0zdtwsc86f0ed8",
    allowUnverifiedCi: "dry-run smoke",
    nodeBin: "node",
    tcbBin: "tcb",
    runCmd: runner.runCmd,
  });
  assert.equal(res.ok, true);
  assert.equal(res.dryRun, true);
  assert.equal(res.executed.length, 0);
  assert.equal(res.plan.length, 6);
  assert.equal(runner.calls.some((c) => c.cmd === "git"), false);
  assert.equal(runner.calls.some((c) => c.cmd === "tcb"), false);
  const ciCall = runner.calls.find((c) => c.args[0] === "scripts/check-remote-ci.mjs");
  assert.deepEqual(ciCall?.args, ["scripts/check-remote-ci.mjs", "--allow-unverified-ci", "dry-run smoke"]);
});

test("release-deploy executes ordered deploy commands only with --confirm-prod-release and parses CLI flags strictly", async () => {
  const { releaseMod } = await loadModules();
  const runner = makeFakeRunner();
  const res = releaseMod.runReleaseDeploy({
    rootDir: ROOT,
    target: "all",
    dryRun: false,
    confirmProdRelease: true,
    envId: "cloud1-d8g0zdtwsc86f0ed8",
    nodeBin: "node",
    tcbBin: "tcb",
    checkDeployConfigExists: () => true,
    runCmd: runner.runCmd,
  });
  assert.equal(res.ok, true);
  assert.equal(res.executed.length, 6);
  const order = runner.calls.map((c) => `${c.cmd} ${c.args.join(" ")}`);
  assert.deepEqual(order, [
    "git status --porcelain",
    "node scripts/guard-env.mjs --release",
    "node scripts/check-remote-ci.mjs",
    "node scripts/ensure-indexes.mjs --dry-run",
    "node scripts/build-admin-dist.mjs",
    "tcb hosting deploy .local-dev/admin-dist /admin -e cloud1-d8g0zdtwsc86f0ed8",
    "node scripts/link-workspaces.mjs",
    "node scripts/build-cloud.mjs",
    "tcb --config-file .local-dev/cloudbaserc.prod.deploy.json fn deploy wxtz-api --force --json",
    "node scripts/ensure-indexes.mjs --apply --env-id cloud1-d8g0zdtwsc86f0ed8",
  ]);

  assert.throws(() => releaseMod.parseCliArgs(["--target", "bogus"]));
  assert.throws(() => releaseMod.parseCliArgs(["--allow-unverified-ci"]));
  assert.throws(() => releaseMod.parseCliArgs(["--unknown-flag"]));
  assert.deepEqual(releaseMod.parseCliArgs(["--target", "hosting", "--dry-run", "--env-id", "env-1"]), {
    target: "hosting",
    dryRun: true,
    confirmProdRelease: false,
    envId: "env-1",
    allowUnverifiedCi: null,
    help: false,
  });

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  assert.equal(pkg.scripts?.["release:deploy"], "node scripts/release-deploy.mjs");
});

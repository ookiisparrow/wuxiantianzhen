import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  MAIN_WORKTREE_PORTS,
  deriveWorktreePorts,
} from "../../../packages/shared/src/worktreePorts.ts";
import {
  DEFAULT_STATE_PATH,
  acquireWorkstationInstanceLock,
  resolveWorkstationStatePath,
} from "../../../packages/workstation/src/server/stateMigrationAndLock.ts";
import { acquireDevDataDirLock } from "../../dev-server.ts";
import {
  executeBranchCleanup,
  formatCleanupReport,
  planBranchCleanup,
  TEMP_BRANCH_RE,
} from "../../clean-merged-branches.mjs";
import {
  inspectWorktreeActivePids,
  isLinkedGitWorktree,
  isPidAlive,
  resolveWorktreeEnv,
  writeWorktreeEnvManifest,
} from "../../worktree-env.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DEV_SERVER_SCRIPT = path.join(REPO_ROOT, "scripts/dev-server.ts");
const PREVIEW_HTML_SCRIPT = path.join(REPO_ROOT, "scripts/preview-html.mjs");

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempGitRepo(prefix = "wxtz-wt-iso-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Test Bot"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), "/.local-dev/\n", "utf8");
  fs.writeFileSync(path.join(dir, "app.txt"), "v1\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

function pickTwoDistinctWorktreeDirs(parentDir) {
  const first = path.join(parentDir, "wt-alpha");
  const firstSlot = deriveWorktreePorts(fs.realpathSync(parentDir) + "/wt-alpha", true).slot;
  for (let i = 1; i <= 20; i++) {
    const candidate = path.join(parentDir, `wt-beta-${i}`);
    const slot = deriveWorktreePorts(`${fs.realpathSync(parentDir)}/wt-beta-${i}`, true).slot;
    if (slot !== firstSlot) return [first, candidate];
  }
  throw new Error("Could not find two worktree paths with distinct hash slots");
}

function getDeadPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    const pid = child.pid;
    child.on("error", reject);
    child.on("exit", () => {
      if (!pid) return reject(new Error("Missing child pid"));
      resolve(pid);
    });
  });
}

function waitForOutput(child, marker, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${marker}\nstdout=${stdout}\nstderr=${stderr}`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.includes(marker)) {
        clearTimeout(timer);
        resolve({ stdout, stderr });
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Exited early (code=${code}, signal=${signal})\nstdout=${stdout}\nstderr=${stderr}`));
    });
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test("deriveWorktreePorts keeps main ports fixed and derives deterministic isolated linked-worktree ports", () => {
  assert.deepEqual(MAIN_WORKTREE_PORTS, { devPort: 3880, workstationPort: 3881, previewPort: 3890 });
  assert.deepEqual(deriveWorktreePorts("/any/main/path", false), {
    slot: 0,
    devPort: 3880,
    workstationPort: 3881,
    previewPort: 3890,
  });

  const a1 = deriveWorktreePorts("/tmp/wxtz/wt-a", true);
  const a2 = deriveWorktreePorts("/tmp/wxtz/wt-a/", true);
  assert.deepEqual(a1, a2);
  assert.ok(a1.slot >= 1 && a1.slot <= 400);
  assert.equal(a1.devPort, 14000 + a1.slot * 10);
  assert.equal(a1.workstationPort, a1.devPort + 1);
  assert.equal(a1.previewPort, a1.devPort + 2);
  assert.notEqual(a1.devPort, MAIN_WORKTREE_PORTS.devPort);
  assert.notEqual(a1.workstationPort, MAIN_WORKTREE_PORTS.workstationPort);
  assert.notEqual(a1.previewPort, MAIN_WORKTREE_PORTS.previewPort);
});

test("resolveWorktreeEnv and resolveWorkstationStatePath isolate 2 linked worktrees from main while honoring env and CLI overrides", () => {
  const mainDir = initTempGitRepo("wxtz-wt-main-");
  const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-wt-links-"));
  try {
    const [wt1, wt2] = pickTwoDistinctWorktreeDirs(wtParent);
    runGit(mainDir, ["worktree", "add", "-b", "swarm/wt-1", wt1, "main"]);
    runGit(mainDir, ["worktree", "add", "-b", "swarm/wt-2", wt2, "main"]);

    const realMain = fs.realpathSync(mainDir);
    const realWt1 = fs.realpathSync(wt1);
    const realWt2 = fs.realpathSync(wt2);

    assert.equal(isLinkedGitWorktree(mainDir), false);
    assert.equal(isLinkedGitWorktree(wt1), true);
    assert.equal(isLinkedGitWorktree(wt2), true);

    const mainEnv = resolveWorktreeEnv(mainDir, {});
    assert.equal(mainEnv.isLinkedWorktree, false);
    assert.equal(mainEnv.slot, 0);
    assert.equal(mainEnv.devPort, 3880);
    assert.equal(mainEnv.workstationPort, 3881);
    assert.equal(mainEnv.previewPort, 3890);
    assert.equal(mainEnv.dataDir, path.join(realMain, ".local-dev"));
    assert.equal(mainEnv.workstationStatePath, DEFAULT_STATE_PATH);

    const env1 = resolveWorktreeEnv(wt1, {});
    const env2 = resolveWorktreeEnv(wt2, {});
    assert.equal(env1.isLinkedWorktree, true);
    assert.equal(env2.isLinkedWorktree, true);
    assert.notEqual(env1.slot, env2.slot);
    assert.notEqual(env1.devPort, env2.devPort);
    assert.notEqual(env1.workstationPort, env2.workstationPort);
    assert.notEqual(env1.previewPort, env2.previewPort);
    assert.equal(env1.dataDir, path.join(realWt1, ".local-dev"));
    assert.equal(env2.dataDir, path.join(realWt2, ".local-dev"));
    assert.equal(env1.workstationStatePath, path.join(realWt1, ".local-dev", "workstation-state.json"));
    assert.equal(env2.workstationStatePath, path.join(realWt2, ".local-dev", "workstation-state.json"));

    const allPorts = [
      mainEnv.devPort, mainEnv.workstationPort, mainEnv.previewPort,
      env1.devPort, env1.workstationPort, env1.previewPort,
      env2.devPort, env2.workstationPort, env2.previewPort,
    ];
    assert.equal(new Set(allPorts).size, 9);

    const customDataDir = path.join(wtParent, "custom-env-data");
    const envOverride = resolveWorktreeEnv(wt1, {
      WXTZ_DEV_PORT: "24880",
      WXTZ_WORKSTATION_PORT: "24881",
      WXTZ_PREVIEW_PORT: "24890",
      WXTZ_DEV_DATA_DIR: customDataDir,
      WXTZ_STATE_PATH: "/tmp/env-ws-state.json",
    });
    assert.equal(envOverride.devPort, 24880);
    assert.equal(envOverride.workstationPort, 24881);
    assert.equal(envOverride.previewPort, 24890);
    assert.equal(envOverride.dataDir, path.resolve(customDataDir));
    assert.equal(envOverride.workstationStatePath, "/tmp/env-ws-state.json");

    const cliDataDir = path.join(wtParent, "custom-cli-data");
    const cliOverride = resolveWorktreeEnv(
      wt1,
      {
        WXTZ_DEV_PORT: "24880",
        WXTZ_WORKSTATION_PORT: "24881",
        WXTZ_PREVIEW_PORT: "24890",
        WXTZ_DEV_DATA_DIR: customDataDir,
      },
      {
        devPort: 0,
        workstationPort: 25881,
        previewPort: 0,
        dataDir: cliDataDir,
      },
    );
    assert.equal(cliOverride.devPort, 0);
    assert.equal(cliOverride.workstationPort, 25881);
    assert.equal(cliOverride.previewPort, 0);
    assert.equal(cliOverride.dataDir, path.resolve(cliDataDir));

    assert.equal(resolveWorkstationStatePath({}, {}, mainDir), DEFAULT_STATE_PATH);
    assert.equal(
      resolveWorkstationStatePath({}, {}, wt1),
      path.join(wt1, ".local-dev", "workstation-state.json"),
    );
    assert.equal(
      resolveWorkstationStatePath({ statePath: "/tmp/explicit.json" }, {}, wt1),
      "/tmp/explicit.json",
    );
    assert.equal(
      resolveWorkstationStatePath({ transport: { fake: true } }, {}, wt1),
      null,
    );
    assert.equal(
      resolveWorkstationStatePath({}, { WXTZ_STATE_PATH: "/tmp/from-env.json" }, wt1),
      "/tmp/from-env.json",
    );
  } finally {
    fs.rmSync(wtParent, { recursive: true, force: true });
    fs.rmSync(mainDir, { recursive: true, force: true });
  }
});

test("writeWorktreeEnvManifest merges service entries atomically and dev-server/preview-html both populate it", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-manifest-"));
  let previewChild = null;
  let devChild = null;
  try {
    const first = writeWorktreeEnvManifest(dataDir, {
      slot: 7,
      devPort: 14070,
      service: "custom-a",
      pid: 111,
      port: 14070,
    });
    assert.equal(first.manifestPath, path.join(dataDir, "worktree-env.json"));
    const second = writeWorktreeEnvManifest(dataDir, {
      slot: 7,
      previewPort: 14072,
      service: "custom-b",
      pid: 222,
      port: 14072,
    });
    assert.equal(second.manifest.devPort, 14070);
    assert.equal(second.manifest.previewPort, 14072);
    assert.equal(second.manifest.services["custom-a"].pid, 111);
    assert.equal(second.manifest.services["custom-b"].pid, 222);

    devChild = spawn(
      process.execPath,
      [DEV_SERVER_SCRIPT, "--port", "0", "--host", "127.0.0.1", "--data-dir", dataDir, "--mock-ports"],
      { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    const devReady = await waitForOutput(devChild, "[wxtz-dev] READY http://127.0.0.1:");
    const devPortMatch = /READY http:\/\/127\.0\.0\.1:(\d+)/.exec(devReady.stdout);
    assert.ok(devPortMatch, devReady.stdout);
    const boundDevPort = Number(devPortMatch[1]);
    assert.ok(boundDevPort > 0);

    previewChild = spawn(
      process.execPath,
      [PREVIEW_HTML_SCRIPT, "--port", "0", "--host", "127.0.0.1", "--data-dir", dataDir],
      { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    const previewReady = await waitForOutput(previewChild, "Listening on http://127.0.0.1:");
    const previewPortMatch = /Listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(previewReady.stdout);
    assert.ok(previewPortMatch, previewReady.stdout);
    const boundPreviewPort = Number(previewPortMatch[1]);
    assert.ok(boundPreviewPort > 0);

    const manifest = JSON.parse(fs.readFileSync(path.join(dataDir, "worktree-env.json"), "utf8"));
    assert.equal(manifest.services["preview-html"].port, boundPreviewPort);
    assert.equal(manifest.services["dev-server"].port, boundDevPort);
    assert.equal(manifest.services["dev-server"].pid, devChild.pid);
    assert.equal(manifest.devPort, boundDevPort);
    assert.equal(manifest.previewPort, boundPreviewPort);
    assert.equal(manifest.dataDir, path.resolve(dataDir));
    await stopChild(previewChild);
    previewChild = null;
    await stopChild(devChild);
    devChild = null;
  } finally {
    await stopChild(previewChild);
    await stopChild(devChild);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("inspectWorktreeActivePids reports live lock holders across lock files and ignores dead PIDs", async () => {
  const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-active-pids-"));
  const localDev = path.join(wtDir, ".local-dev");
  fs.mkdirSync(localDev, { recursive: true });
  try {
    const deadPid = await getDeadPid();
    assert.equal(isPidAlive(deadPid), false);

    const devLock = acquireDevDataDirLock(localDev, process.pid);
    assert.equal(devLock.acquired, true);
    const wsLock = acquireWorkstationInstanceLock(path.join(localDev, "workstation-state.json"), deadPid);
    assert.equal(wsLock.acquired, true);
    fs.writeFileSync(path.join(localDev, "instance.json"), JSON.stringify({ pid: process.pid }), "utf8");
    fs.writeFileSync(path.join(localDev, "extra.lock"), `${process.pid}\n`, "utf8");
    fs.writeFileSync(path.join(localDev, "worktree-env.json"), JSON.stringify({ pid: process.pid }), "utf8");

    const active = inspectWorktreeActivePids(wtDir);
    assert.deepEqual(
      active.map((h) => h.file),
      [".local-dev/db.json.lock", ".local-dev/extra.lock", ".local-dev/instance.json"],
    );
    assert.ok(active.every((h) => h.pid === process.pid));
    if (devLock.acquired) devLock.release();
    if (wsLock.acquired) wsLock.release();
  } finally {
    fs.rmSync(wtDir, { recursive: true, force: true });
  }
});

test("clean-merged-branches recognizes *-fork-* branches, blocks live PID locks, allows dead PIDs, and protects dirty/unmerged worktrees", async () => {
  assert.equal(TEMP_BRANCH_RE.test("subagent-foo"), true);
  assert.equal(TEMP_BRANCH_RE.test("swarm/bar"), true);
  assert.equal(TEMP_BRANCH_RE.test("wuxiantianzhen-fork-20261214-1521-5a03dd3f"), true);
  assert.equal(TEMP_BRANCH_RE.test("wip/keep-fork-20261214-1521-5a03dd3f"), false);
  assert.equal(TEMP_BRANCH_RE.test("foo-fork-20261214-1521-nothex"), false);

  const dir = initTempGitRepo("wxtz-clean-main-");
  const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-clean-wt-"));
  try {
    const deadPid = await getDeadPid();

    const liveWt = path.join(wtRoot, "live-fork");
    runGit(dir, ["worktree", "add", "-b", "repo-fork-20261220-0800-a1b2c3d4", liveWt, "main"]);
    fs.mkdirSync(path.join(liveWt, ".local-dev"), { recursive: true });
    fs.writeFileSync(path.join(liveWt, ".local-dev", "workstation-state.json.lock"), `${process.pid}\n`, "utf8");

    const deadWt = path.join(wtRoot, "dead-fork");
    runGit(dir, ["worktree", "add", "-b", "repo-fork-20261220-0801-deadbeef", deadWt, "main"]);
    fs.mkdirSync(path.join(deadWt, ".local-dev"), { recursive: true });
    fs.writeFileSync(path.join(deadWt, ".local-dev", "db.json.lock"), `${deadPid}\n`, "utf8");

    const dirtyWt = path.join(wtRoot, "dirty-fork");
    runGit(dir, ["worktree", "add", "-b", "repo-fork-20261220-0802-1234abcd", dirtyWt, "main"]);
    fs.writeFileSync(path.join(dirtyWt, "unsaved.txt"), "keep\n", "utf8");

    const unmergedWt = path.join(wtRoot, "unmerged-fork");
    runGit(dir, ["worktree", "add", "-b", "repo-fork-20261220-0803-5678ef90", unmergedWt, "main"]);
    fs.writeFileSync(path.join(unmergedWt, "wip.txt"), "unmerged\n", "utf8");
    runGit(unmergedWt, ["add", "wip.txt"]);
    runGit(unmergedWt, ["commit", "-m", "unmerged fork commit"]);

    runGit(dir, ["branch", "wip/keep-fork-20261220-0804-0000aaaa"]);

    const dry = executeBranchCleanup(dir, { apply: false, withWorktrees: true });
    assert.equal(dry.applied, false);
    assert.deepEqual(dry.deletedBranches, []);
    assert.deepEqual(dry.removedWorktrees, []);

    const plan = planBranchCleanup(dir);
    assert.deepEqual(plan.worktreeMergedClean.map((b) => b.name), ["repo-fork-20261220-0801-deadbeef"]);
    assert.deepEqual(plan.skippedActiveWorktree.map((b) => b.name), ["repo-fork-20261220-0800-a1b2c3d4"]);
    assert.match(plan.skippedActiveWorktree[0].reason, new RegExp(String(process.pid)));
    assert.deepEqual(plan.skippedDirtyWorktree.map((b) => b.name), ["repo-fork-20261220-0802-1234abcd"]);
    assert.deepEqual(plan.skippedUnmerged.map((b) => b.name), ["repo-fork-20261220-0803-5678ef90"]);
    assert.deepEqual(plan.outsideScope.map((b) => b.name), ["wip/keep-fork-20261220-0804-0000aaaa"]);

    const dryReport = formatCleanupReport(dry, { withWorktrees: true });
    assert.match(dryReport, /存活进程锁/);
    assert.match(dryReport, new RegExp(String(process.pid)));

    const applied = executeBranchCleanup(dir, { apply: true, withWorktrees: true });
    assert.equal(applied.applied, true);
    assert.deepEqual(applied.errors, []);
    assert.deepEqual(applied.deletedBranches, ["repo-fork-20261220-0801-deadbeef"]);
    assert.equal(applied.removedWorktrees.length, 1);
    assert.equal(fs.existsSync(deadWt), false);
    assert.equal(fs.existsSync(liveWt), true);
    assert.equal(fs.existsSync(dirtyWt), true);
    assert.equal(fs.existsSync(unmergedWt), true);

    let checks = 0;
    const toctouBlocked = executeBranchCleanup(dir, {
      apply: true,
      withWorktrees: true,
      isPidAlive: () => ++checks > 1,
    });
    assert.equal(toctouBlocked.applied, true);
    assert.deepEqual(toctouBlocked.removedWorktrees, []);
    assert.deepEqual(toctouBlocked.deletedBranches, []);
    assert.equal(toctouBlocked.errors.length, 1);
    assert.match(toctouBlocked.errors[0], new RegExp(String(process.pid)));
    assert.equal(fs.existsSync(liveWt), true);

    const detachedWt = path.join(wtRoot, "detached-clean");
    runGit(dir, ["worktree", "add", "--detach", detachedWt, "main"]);
    runGit(dir, ["checkout", "-b", "fix/squash-merged-pr"]);
    fs.writeFileSync(path.join(dir, "sq.txt"), "squash\n", "utf8");
    runGit(dir, ["add", "sq.txt"]);
    runGit(dir, ["commit", "-m", "squash candidate"]);
    const squashOid = runGit(dir, ["rev-parse", "HEAD"]);
    runGit(dir, ["checkout", "-b", "fix/reused-with-new-commit"]);
    fs.writeFileSync(path.join(dir, "extra.txt"), "keep local commit\n", "utf8");
    runGit(dir, ["add", "extra.txt"]);
    runGit(dir, ["commit", "-m", "unmerged local commit after PR"]);
    runGit(dir, ["checkout", "main"]);
    runGit(dir, ["branch", "wip/never-delete"]);

    const mergedPrHeads = new Map([
      ["fix/squash-merged-pr", new Set([squashOid])],
      ["fix/reused-with-new-commit", new Set([squashOid])],
      ["wip/never-delete", new Set([squashOid])],
    ]);
    const extPlan = planBranchCleanup(dir, { mergedPrHeads });
    assert.equal(extPlan.detachedWorktreeClean.length, 1);
    assert.deepEqual(extPlan.standaloneMerged.map((b) => b.name), ["fix/squash-merged-pr"]);
    assert.ok(extPlan.skippedUnmerged.some((b) => b.name === "fix/reused-with-new-commit"));
    assert.ok(extPlan.outsideScope.some((b) => b.name === "wip/never-delete"));

    const extApplied = executeBranchCleanup(dir, {
      apply: true,
      withWorktrees: true,
      mergedPrHeads,
    });
    assert.equal(extApplied.applied, true);
    assert.deepEqual(extApplied.errors, []);
    assert.deepEqual(extApplied.deletedBranches, ["fix/squash-merged-pr"]);
    assert.equal(fs.existsSync(detachedWt), false);
    assert.match(runGit(dir, ["branch", "--list", "fix/reused-with-new-commit"]), /fix\/reused-with-new-commit/);
    assert.match(runGit(dir, ["branch", "--list", "wip/never-delete"]), /wip\/never-delete/);

    // Detached worktrees with active BISECT_LOG or gitignored local files must be protected
    const bisectWt = path.join(wtRoot, "detached-bisect");
    runGit(dir, ["worktree", "add", "--detach", bisectWt, "main"]);
    const rawBisectGitDir = runGit(bisectWt, ["rev-parse", "--git-dir"]);
    const bisectGitDir = path.isAbsolute(rawBisectGitDir) ? rawBisectGitDir : path.resolve(bisectWt, rawBisectGitDir);
    fs.writeFileSync(path.join(bisectGitDir, "BISECT_LOG"), "git bisect start\n", "utf8");

    const ignoredWt = path.join(wtRoot, "detached-ignored");
    runGit(dir, ["worktree", "add", "--detach", ignoredWt, "main"]);
    fs.mkdirSync(path.join(ignoredWt, ".local-dev"), { recursive: true });
    fs.writeFileSync(path.join(ignoredWt, ".local-dev", "keep.db"), "secret\n", "utf8");

    const guardedPlan = planBranchCleanup(dir);
    assert.equal(guardedPlan.detachedWorktreeClean.length, 0);
    const bisectSkip = guardedPlan.skippedDirtyWorktree.find((d) => d.worktreePath === bisectWt || fs.realpathSync(d.worktreePath) === fs.realpathSync(bisectWt));
    const ignoredSkip = guardedPlan.skippedDirtyWorktree.find((d) => d.worktreePath === ignoredWt || fs.realpathSync(d.worktreePath) === fs.realpathSync(ignoredWt));
    assert.ok(bisectSkip, JSON.stringify(guardedPlan.skippedDirtyWorktree));
    assert.match(bisectSkip.reason, /BISECT_LOG/);
    assert.ok(ignoredSkip, JSON.stringify(guardedPlan.skippedDirtyWorktree));
    assert.match(ignoredSkip.reason, /被忽略/);

    const guardedApply = executeBranchCleanup(dir, { apply: true, withWorktrees: true });
    assert.equal(guardedApply.removedWorktrees.length, 0);
    assert.equal(fs.existsSync(bisectWt), true);
    assert.equal(fs.existsSync(ignoredWt), true);
  } finally {
    fs.rmSync(wtRoot, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("control-bizflow cleanup triggers closeDedicatedEgoSpace fallback when useTaskSpace throws", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bizflow-cleanup-"));
  const countFile = path.join(tmpDir, "calls.jsonl");
  const fakeEgoJs = path.join(tmpDir, "fake-ego.mjs");
  const fakeEgoBin = path.join(tmpDir, "fake-ego");
  const scriptPath = path.join(REPO_ROOT, ".agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts");
  try {
    fs.writeFileSync(
      fakeEgoJs,
      `import fs from "node:fs";
const args = process.argv.slice(2);
const body = args[args.length - 1] === "-e" ? "" : (args.includes("-e") ? args[args.indexOf("-e") + 1] : fs.readFileSync(0, "utf8"));
const isUseTaskSpace = body.includes("useTaskSpace(");
fs.appendFileSync(${JSON.stringify(countFile)}, JSON.stringify({ isUseTaskSpace, bodyPreview: body.slice(0, 120) }) + "\\n");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const fn = new AsyncFunction("useTaskSpace", "listTaskSpaces", "closeTaskSpace", "finishTaskSpace", body);
await fn(
  async () => { throw new Error("task space gone"); },
  async () => [],
  async () => ({ closed: true }),
  async () => ({ closed: true }),
);
`,
      "utf8",
    );
    fs.writeFileSync(fakeEgoBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeEgoJs)} "$@"\n`, { mode: 0o755 });
    const runId = `testcleanup${process.pid}`;
    const res = execFileSync(
      process.execPath,
      [scriptPath, "cleanup", "--run-id", runId],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, WXTZ_EGO_BROWSER_BIN: fakeEgoBin },
      },
    );
    const parsed = JSON.parse(res);
    assert.equal(parsed.ok, true);
    assert.doesNotMatch(parsed.egoCleanup.admin.detail ?? "", /via useTaskSpace/);
    const calls = fs.readFileSync(countFile, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(calls[0]?.isUseTaskSpace, true);
    assert.ok(calls.length >= 2, `expected closeDedicatedEgoSpace fallback call after useTaskSpace error, got ${calls.length}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

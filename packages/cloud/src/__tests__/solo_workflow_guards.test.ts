import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-solo-workflow-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Test Bot"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), "/.local-dev/\n", "utf8");
  fs.writeFileSync(path.join(dir, "app.txt"), "v1\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

type VerifyReceiptModule = {
  REQUIRED_VERIFY_STEPS: readonly string[];
  getReceiptPath: (rootDir?: string) => string;
  writeVerifyReceipt: (
    rootDir: string,
    opts: { steps: Array<{ name: string; ok: boolean; durationMs: number }>; startedAtMs: number; finishedAtMs?: number },
  ) => { commit: string; shortCommit: string; digest: string; worktreeClean: boolean };
  evaluateVerifyReceipt: (
    rootDir?: string,
    opts?: { targetCommit?: string },
  ) => {
    okForStatus: boolean;
    okForPush: boolean;
    status: string;
    reason: string;
  };
};

type PrePushModule = {
  parsePrePushLines: (text: string) => Array<{ localRef: string; localSha: string; remoteRef: string; remoteSha: string }>;
  checkPrePushRefs: (
    rootDir: string,
    refs: Array<{ localRef: string; localSha: string; remoteRef: string; remoteSha: string }>,
    opts?: { allowProtectedBranch?: boolean; baseRef?: string; env?: Record<string, string | undefined> },
  ) => { ok: boolean; failures: Array<{ ref: string; status?: string; reason: string }> };
};

type BranchCleanModule = {
  planBranchCleanup: (rootDir: string, opts?: { baseBranch?: string }) => {
    standaloneMerged: Array<{ name: string }>;
    worktreeMergedClean: Array<{ name: string; worktreePath: string }>;
    skippedDirtyWorktree: Array<{ name: string; reason: string }>;
    skippedUnmerged: Array<{ name: string }>;
    outsideScope: Array<{ name: string }>;
  };
  executeBranchCleanup: (
    rootDir: string,
    opts?: { apply?: boolean; withWorktrees?: boolean; baseBranch?: string },
  ) => {
    applied: boolean;
    deletedBranches: string[];
    removedWorktrees: string[];
    errors: string[];
  };
  formatCleanupReport: (
    result: {
      applied: boolean;
      deletedBranches: string[];
      removedWorktrees: string[];
      errors: string[];
    },
    opts?: { withWorktrees?: boolean },
  ) => string;
};

async function loadModules() {
  const receiptMod = (await import(pathToFileURL(path.join(ROOT, "scripts/verify-receipt.mjs")).href)) as VerifyReceiptModule;
  const prePushMod = (await import(pathToFileURL(path.join(ROOT, "scripts/pre-push-guard.mjs")).href)) as PrePushModule;
  const branchMod = (await import(pathToFileURL(path.join(ROOT, "scripts/clean-merged-branches.mjs")).href)) as BranchCleanModule;
  return { receiptMod, prePushMod, branchMod };
}

test("Pre-push guard: .githooks/pre-push exists and verify receipt blocks missing, tampered, dirty, and stale receipts", async () => {
  assert.equal(fs.existsSync(path.join(ROOT, ".githooks/pre-push")), true, ".githooks/pre-push must exist");
  const { receiptMod, prePushMod } = await loadModules();
  const dir = initTempGitRepo();
  try {
    const allOkSteps = receiptMod.REQUIRED_VERIFY_STEPS.map((name) => ({ name, ok: true, durationMs: 12 }));
    const head1 = runGit(dir, ["rev-parse", "HEAD"]);

    // 1) Missing receipt blocks both status and push
    const missing = receiptMod.evaluateVerifyReceipt(dir);
    assert.equal(missing.okForStatus, false);
    assert.equal(missing.okForPush, false);
    assert.equal(missing.status, "missing");

    const pushMissing = prePushMod.checkPrePushRefs(dir, [
      { localRef: "refs/heads/main", localSha: head1, remoteRef: "refs/heads/main", remoteSha: "0".repeat(40) },
    ]);
    assert.equal(pushMissing.ok, false);

    // 2) Clean verify writes valid receipt and allows push (including annotated tag pointing to head1)
    receiptMod.writeVerifyReceipt(dir, { steps: allOkSteps, startedAtMs: Date.now() - 500 });
    const clean = receiptMod.evaluateVerifyReceipt(dir);
    assert.equal(clean.okForStatus, true);
    assert.equal(clean.okForPush, true);
    assert.equal(clean.status, "valid_clean");

    runGit(dir, ["tag", "-a", "v1.0.99", "-m", "release"]);
    const tagObj = runGit(dir, ["rev-parse", "refs/tags/v1.0.99"]);
    const pushClean = prePushMod.checkPrePushRefs(dir, [
      { localRef: "refs/heads/feat/verified-branch", localSha: head1, remoteRef: "refs/heads/feat/verified-branch", remoteSha: "0".repeat(40) },
      { localRef: "refs/tags/v1.0.99", localSha: tagObj, remoteRef: "refs/tags/v1.0.99", remoteSha: "0".repeat(40) },
    ]);
    assert.equal(pushClean.ok, true, JSON.stringify(pushClean.failures));

    for (const protectedRef of ["refs/heads/main", "refs/heads/master"]) {
      const directPush = prePushMod.checkPrePushRefs(dir, [
        { localRef: "refs/heads/feat/verified-branch", localSha: head1, remoteRef: protectedRef, remoteSha: "0".repeat(40) },
      ]);
      assert.equal(directPush.ok, false, `expected direct push to ${protectedRef} to be blocked`);
      assert.equal(directPush.failures[0]?.status, "protected_branch");
      const deletePush = prePushMod.checkPrePushRefs(dir, [
        { localRef: "(delete)", localSha: "0".repeat(40), remoteRef: protectedRef, remoteSha: head1 },
      ]);
      assert.equal(deletePush.ok, false, `expected delete push to ${protectedRef} to be blocked`);
      assert.equal(deletePush.failures[0]?.status, "protected_branch");
    }

    // 3) Branch deletion ref (zero SHA) is allowed
    const pushDelete = prePushMod.checkPrePushRefs(dir, [
      { localRef: "(delete)", localSha: "0".repeat(40), remoteRef: "refs/heads/old", remoteSha: head1 },
    ]);
    assert.equal(pushDelete.ok, true);

    // 4) Tampering receipt JSON fails digest verification
    const receiptPath = receiptMod.getReceiptPath(dir);
    const tampered = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
    tampered.durationMs = 999999;
    fs.writeFileSync(receiptPath, JSON.stringify(tampered), "utf8");
    const tamperRes = receiptMod.evaluateVerifyReceipt(dir);
    assert.equal(tamperRes.okForStatus, false);
    assert.equal(tamperRes.okForPush, false);
    assert.equal(tamperRes.status, "tampered_digest");

    // 5) Missing required step fails closed even with recomputed receipt
    receiptMod.writeVerifyReceipt(dir, { steps: allOkSteps.slice(0, -1), startedAtMs: Date.now() - 200 });
    const missingStep = receiptMod.evaluateVerifyReceipt(dir);
    assert.equal(missingStep.okForStatus, false);
    assert.equal(missingStep.okForPush, false);
    assert.equal(missingStep.status, "incomplete_steps");

    // 6) Dirty-worktree verify never allows git push, and editing again invalidates even dirty receipt
    fs.writeFileSync(path.join(dir, "app.txt"), "v2-dirty\n", "utf8");
    receiptMod.writeVerifyReceipt(dir, { steps: allOkSteps, startedAtMs: Date.now() - 200 });
    const dirtyOk = receiptMod.evaluateVerifyReceipt(dir);
    assert.equal(dirtyOk.okForStatus, false);
    assert.equal(dirtyOk.okForPush, false);
    assert.equal(dirtyOk.status, "valid_dirty_uncommitted");

    fs.writeFileSync(path.join(dir, "app.txt"), "v3-edited\n", "utf8");
    const staleAfterEdit = receiptMod.evaluateVerifyReceipt(dir);
    assert.equal(staleAfterEdit.status, "stale_after_edit");

    // 7) Committing new commit invalidates old commit receipt
    runGit(dir, ["add", "app.txt"]);
    runGit(dir, ["commit", "-m", "v3"]);
    const head2 = runGit(dir, ["rev-parse", "HEAD"]);
    const mismatch = prePushMod.checkPrePushRefs(dir, [
      { localRef: "refs/heads/main", localSha: head2, remoteRef: "refs/heads/main", remoteSha: head1 },
    ]);
    assert.equal(mismatch.ok, false);

    // 8) Feature branch conflicting with origin/main is blocked before push with actionable merge guidance
    runGit(dir, ["checkout", "-b", "fix/conflicting-pr", head1]);
    fs.writeFileSync(path.join(dir, "app.txt"), "branch-edit\n", "utf8");
    runGit(dir, ["add", "app.txt"]);
    runGit(dir, ["commit", "-m", "branch conflicting edit"]);
    const branchSha = runGit(dir, ["rev-parse", "HEAD"]);
    runGit(dir, ["update-ref", "refs/remotes/origin/main", head2]);
    receiptMod.writeVerifyReceipt(dir, { steps: allOkSteps, startedAtMs: Date.now() - 200 });
    const conflictPush = prePushMod.checkPrePushRefs(dir, [
      { localRef: "refs/heads/fix/conflicting-pr", localSha: branchSha, remoteRef: "refs/heads/fix/conflicting-pr", remoteSha: "0".repeat(40) },
    ]);
    assert.equal(conflictPush.ok, false);
    assert.equal(conflictPush.failures[0]?.status, "base_merge_conflict");
    assert.match(conflictPush.failures[0]?.reason ?? "", /git merge origin\/main/);

    runGit(dir, ["checkout", "--ours", "app.txt"]);
    runGit(dir, ["merge", "-s", "ours", "refs/remotes/origin/main", "-m", "resolve conflict"]);
    const mergedSha = runGit(dir, ["rev-parse", "HEAD"]);
    receiptMod.writeVerifyReceipt(dir, { steps: allOkSteps, startedAtMs: Date.now() - 200 });
    const resolvedPush = prePushMod.checkPrePushRefs(dir, [
      { localRef: "refs/heads/fix/conflicting-pr", localSha: mergedSha, remoteRef: "refs/heads/fix/conflicting-pr", remoteSha: branchSha },
    ]);
    assert.equal(resolvedPush.ok, true, JSON.stringify(resolvedPush.failures));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Branch cleanup guard: defaults to dry-run and protects unmerged, non-temp, and dirty worktrees", async () => {
  const { branchMod } = await loadModules();
  const dir = initTempGitRepo();
  const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-solo-wt-"));
  try {
    // Standalone merged temp branch
    runGit(dir, ["branch", "subagent-merged-solo"]);
    // Non-temp branch (must never be touched)
    runGit(dir, ["branch", "wip/keep-me"]);
    // Unmerged temp branch (must never be deleted)
    runGit(dir, ["checkout", "-b", "swarm/unmerged-work"]);
    fs.writeFileSync(path.join(dir, "unmerged.txt"), "keep\n", "utf8");
    runGit(dir, ["add", "unmerged.txt"]);
    runGit(dir, ["commit", "-m", "unmerged"]);
    runGit(dir, ["checkout", "main"]);

    // Merged temp branch attached to a CLEAN worktree
    const cleanWtDir = path.join(wtRoot, "clean-wt");
    runGit(dir, ["worktree", "add", "-b", "swarm/clean-wt", cleanWtDir, "main"]);

    // Merged temp branch attached to a DIRTY worktree (must be protected)
    const dirtyWtDir = path.join(wtRoot, "dirty-wt");
    runGit(dir, ["worktree", "add", "-b", "subagent-dirty-wt", dirtyWtDir, "main"]);
    fs.writeFileSync(path.join(dirtyWtDir, "unsaved.txt"), "do-not-delete\n", "utf8");

    // 1) Dry-run must plan accurately and delete nothing
    const dry = branchMod.executeBranchCleanup(dir, { apply: false });
    assert.equal(dry.applied, false);
    assert.deepEqual(dry.deletedBranches, []);

    const plan = branchMod.planBranchCleanup(dir);
    assert.deepEqual(plan.standaloneMerged.map((b) => b.name), ["subagent-merged-solo"]);
    assert.deepEqual(plan.worktreeMergedClean.map((b) => b.name), ["swarm/clean-wt"]);
    assert.deepEqual(plan.skippedDirtyWorktree.map((b) => b.name), ["subagent-dirty-wt"]);
    assert.deepEqual(plan.skippedUnmerged.map((b) => b.name), ["swarm/unmerged-work"]);
    assert.deepEqual(plan.outsideScope.map((b) => b.name), ["wip/keep-me"]);

    // 2) Apply without --with-worktrees deletes ONLY standalone merged branch
    const applyStandalone = branchMod.executeBranchCleanup(dir, { apply: true, withWorktrees: false });
    assert.deepEqual(applyStandalone.errors, []);
    assert.deepEqual(applyStandalone.deletedBranches, ["subagent-merged-solo"]);
    assert.deepEqual(applyStandalone.removedWorktrees, []);

    // 3) Apply WITH --with-worktrees removes clean worktree & deletes branch, still preserving dirty/unmerged/wip
    const applyAll = branchMod.executeBranchCleanup(dir, { apply: true, withWorktrees: true });
    assert.deepEqual(applyAll.errors, []);
    assert.deepEqual(applyAll.deletedBranches, ["swarm/clean-wt"]);
    assert.equal(applyAll.removedWorktrees.length, 1);

    const remaining = runGit(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split(/\r?\n/).sort();
    assert.deepEqual(remaining, ["main", "subagent-dirty-wt", "swarm/unmerged-work", "wip/keep-me"]);
  } finally {
    fs.rmSync(wtRoot, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Solo workflow guard: branch cleanup --apply refuses to mutate when current branch is not baseBranch", async () => {
  const { branchMod } = await loadModules();
  const dir = initTempGitRepo();
  const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-solo-wt-offbase-"));
  try {
    runGit(dir, ["branch", "wip/behind-main"]);

    fs.writeFileSync(path.join(dir, "app.txt"), "v2\n", "utf8");
    runGit(dir, ["add", "app.txt"]);
    runGit(dir, ["commit", "-m", "advance main"]);

    runGit(dir, ["branch", "subagent-merged-on-main"]);
    const cleanWtDir = path.join(wtRoot, "clean-wt");
    runGit(dir, ["worktree", "add", "-b", "swarm/clean-wt-on-main", cleanWtDir, "main"]);

    runGit(dir, ["checkout", "wip/behind-main"]);

    const dry = branchMod.executeBranchCleanup(dir, { apply: false });
    assert.equal(dry.applied, false);
    assert.deepEqual(dry.errors, []);

    const blocked = branchMod.executeBranchCleanup(dir, { apply: true, withWorktrees: true });
    assert.equal(blocked.applied, false);
    assert.deepEqual(blocked.deletedBranches, []);
    assert.deepEqual(blocked.removedWorktrees, []);
    assert.equal(blocked.errors.length, 1);
    assert.match(blocked.errors[0] ?? "", /git checkout main/);

    const report = branchMod.formatCleanupReport(blocked, { withWorktrees: true });
    assert.match(report, /前置校验未通过/);
    assert.match(report, /git checkout main/);

    assert.equal(fs.existsSync(cleanWtDir), true, "clean worktree must remain intact when aborted");
    const branchesAfterAbort = runGit(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
      .split(/\r?\n/)
      .sort();
    assert.deepEqual(branchesAfterAbort, ["main", "subagent-merged-on-main", "swarm/clean-wt-on-main", "wip/behind-main"]);

    runGit(dir, ["checkout", "main"]);
    const applied = branchMod.executeBranchCleanup(dir, { apply: true, withWorktrees: true });
    assert.equal(applied.applied, true);
    assert.deepEqual(applied.errors, []);
    assert.deepEqual(applied.deletedBranches.sort(), ["subagent-merged-on-main", "swarm/clean-wt-on-main"]);
    assert.equal(applied.removedWorktrees.length, 1);
    assert.equal(fs.existsSync(cleanWtDir), false, "clean worktree should be removed after switching to main");
  } finally {
    fs.rmSync(wtRoot, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

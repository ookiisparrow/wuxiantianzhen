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
  ) => { ok: boolean; failures: Array<{ ref: string; reason: string }> };
};

type ProjectStatusModule = {
  parseRoadmap: (md: string) => {
    items: Array<{ id: string; stage: string; title: string; status: string; commits: string[]; tags: string[] }>;
    schemaErrors: string[];
  };
  auditRoadmapBindings: (
    rootDir: string,
    parsed: ReturnType<ProjectStatusModule["parseRoadmap"]>,
  ) => { ok: boolean; total: number; counts: Record<string, number>; issues: string[] };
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
  const statusMod = (await import(pathToFileURL(path.join(ROOT, "scripts/project-status.mjs")).href)) as ProjectStatusModule;
  const branchMod = (await import(pathToFileURL(path.join(ROOT, "scripts/clean-merged-branches.mjs")).href)) as BranchCleanModule;
  return { receiptMod, prePushMod, statusMod, branchMod };
}

test("Solo workflow guard: live ROADMAP.md, solo-workflow.md, and .githooks/pre-push stay valid and linked", async () => {
  const { statusMod } = await loadModules();
  const roadmapPath = path.join(ROOT, "ROADMAP.md");
  const rulePath = path.join(ROOT, ".agents/rules/solo-workflow.md");
  const hookPath = path.join(ROOT, ".githooks/pre-push");

  assert.equal(fs.existsSync(roadmapPath), true, "ROADMAP.md must exist at repo root");
  assert.equal(fs.existsSync(rulePath), true, ".agents/rules/solo-workflow.md must exist");
  assert.equal(fs.existsSync(hookPath), true, ".githooks/pre-push must exist");

  const roadmapText = fs.readFileSync(roadmapPath, "utf8");
  const parsed = statusMod.parseRoadmap(roadmapText);
  assert.ok(parsed.items.length >= 6, `Expected >=6 roadmap items, got ${parsed.items.length}`);
  assert.deepEqual(parsed.schemaErrors, [], parsed.schemaErrors.join("\n"));

  const audit = statusMod.auditRoadmapBindings(ROOT, parsed);
  assert.equal(audit.ok, true, `ROADMAP.md binding audit failed:\n${audit.issues.join("\n")}`);

  const links = [...roadmapText.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)].map((m) => m[1] ?? "").filter(Boolean);
  const brokenLinks: string[] = [];
  for (const href of links) {
    if (/^(?:https?:|mailto:|#)/i.test(href)) continue;
    const targetPath = path.resolve(ROOT, href.split("#")[0] ?? "");
    if (!fs.existsSync(targetPath)) brokenLinks.push(href);
  }
  assert.deepEqual(brokenLinks, [], `Broken local links in ROADMAP.md: ${brokenLinks.join(", ")}`);
});

test("Solo workflow guard: verify receipt & pre-push guard block missing, tampered, dirty, and stale receipts", async () => {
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
      { localRef: "refs/heads/main", localSha: head1, remoteRef: "refs/heads/main", remoteSha: "0".repeat(40) },
      { localRef: "refs/tags/v1.0.99", localSha: tagObj, remoteRef: "refs/tags/v1.0.99", remoteSha: "0".repeat(40) },
    ]);
    assert.equal(pushClean.ok, true, JSON.stringify(pushClean.failures));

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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Solo workflow guard: ROADMAP audit rejects non-4-state statuses and invalid/missing commit bindings", async () => {
  const { statusMod } = await loadModules();
  const dir = initTempGitRepo();
  try {
    const validHead = runGit(dir, ["rev-parse", "--short=7", "HEAD"]);
    runGit(dir, ["tag", "v1.0.1"]);

    const badMd = [
      "| 编号 | 阶段 | 任务 | 状态 | 绑定提交 / Tag | 验收证据与阻塞说明 |",
      "| :--- | :--- | :--- | :--- | :--- | :--- |",
      `| R0-1 | 第0站 | 非法状态项 | 基本完成 | \`${validHead}\` | test |`,
      "| R0-2 | 第0站 | 已验收却无提交号 | 已验收待上线 | `-` | test |",
      "| R0-3 | 第0站 | 已验收绑假提交号 | 已验收待上线 | `deadbeef` | test |",
      "| R0-4 | 第0站 | 已上线绑假Tag | 已上线 | `v9.9.9` | test |",
    ].join("\n");
    const badParsed = statusMod.parseRoadmap(badMd);
    const badAudit = statusMod.auditRoadmapBindings(dir, badParsed);
    assert.equal(badAudit.ok, false);
    assert.ok(badAudit.issues.length >= 4, `Expected >=4 audit issues, got ${JSON.stringify(badAudit.issues)}`);

    const goodMd = [
      "| 编号 | 阶段 | 任务 | 状态 | 绑定提交 / Tag | 验收证据与阻塞说明 |",
      "| :--- | :--- | :--- | :--- | :--- | :--- |",
      "| R0-1 | 第0站 | 正式版上线 | 已上线 | `v1.0.1` | ok |",
      `| R0-2 | 第0站 | 已验待上 | 已验收待上线 | \`${validHead}\` | ok |`,
      "| R0-3 | 第0站 | 待验收 | 待验收 | `-` | ok |",
      "| R0-4 | 第0站 | 待做 | 待做 | `-` | ok |",
    ].join("\n");
    const goodAudit = statusMod.auditRoadmapBindings(dir, statusMod.parseRoadmap(goodMd));
    assert.equal(goodAudit.ok, true, goodAudit.issues.join("\n"));
    assert.equal(goodAudit.counts["已上线"], 1);
    assert.equal(goodAudit.counts["已验收待上线"], 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Solo workflow guard: branch cleanup defaults to dry-run and protects unmerged, non-temp, and dirty worktrees", async () => {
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

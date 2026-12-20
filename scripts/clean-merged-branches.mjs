#!/usr/bin/env node
/**
 * Safe cleanup helper for merged temporary `subagent-*`, `swarm/*`, and `*-fork-YYYYMMDD-HHMM-<hex>` branches.
 *
 * Defaults to DRY-RUN (read-only listing). Never deletes unmerged branches,
 * never touches non-temp branches (`main`, `wip/*`, `legacy-*`, etc.), and
 * refuses to remove any linked worktree that contains uncommitted files or live lock PIDs.
 *
 * Usage:
 *   npm run branches:clean                             # dry-run listing only
 *   npm run branches:clean -- --apply                  # delete standalone merged temp branches
 *   npm run branches:clean -- --apply --with-worktrees # also remove clean merged worktrees, then delete branches
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectWorktreeActivePids, isPidAlive } from "./worktree-env.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TEMP_BRANCH_RE = /^(?:subagent-|swarm\/|[^/]+-fork-\d{8}-\d{4}-[0-9a-fA-F]+$)/;

function tryGit(rootDir, args) {
  try {
    const out = execFileSync("git", ["-c", "core.quotepath=false", ...args], {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, out: out.trim() };
  } catch (err) {
    const stderr = err && typeof err === "object" && "stderr" in err ? String(err.stderr ?? "") : String(err);
    return { ok: false, out: "", error: stderr.trim() || String(err) };
  }
}

function parseWorktrees(porcelainText) {
  const worktrees = [];
  let current = null;
  for (const rawLine of porcelainText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) worktrees.push(current);
      current = null;
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current) worktrees.push(current);
      current = { path: line.slice("worktree ".length).trim(), branch: null, prunable: false };
    } else if (current && line.startsWith("branch refs/heads/")) {
      current.branch = line.slice("branch refs/heads/".length).trim();
    } else if (current && line.startsWith("prunable")) {
      current.prunable = true;
    }
  }
  if (current) worktrees.push(current);
  return worktrees;
}

export function planBranchCleanup(rootDir = ROOT, opts = {}) {
  const baseBranch = opts.baseBranch ?? "main";
  const currentBranchRes = tryGit(rootDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const currentBranch = currentBranchRes.ok ? currentBranchRes.out : "";

  const baseExists = tryGit(rootDir, ["rev-parse", "--verify", `refs/heads/${baseBranch}`]).ok;
  if (!baseExists) {
    throw new Error(`Base branch "${baseBranch}" does not exist in ${rootDir}`);
  }

  const refsRes = tryGit(rootDir, [
    "for-each-ref",
    "--format=%(refname:short)\t%(objectname:short)\t%(committerdate:short)",
    "refs/heads",
  ]);
  const allBranches = refsRes.ok && refsRes.out
    ? refsRes.out
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [name, sha, date] = line.split("\t");
          return { name, sha, date };
        })
    : [];

  const wtRes = tryGit(rootDir, ["worktree", "list", "--porcelain"]);
  const worktrees = wtRes.ok && wtRes.out ? parseWorktrees(wtRes.out) : [];
  const worktreeByBranch = new Map();
  const rootReal = fs.realpathSync(rootDir);
  for (const wt of worktrees) {
    if (!wt.branch) continue;
    const isMainWorktree = fs.existsSync(wt.path) && fs.realpathSync(wt.path) === rootReal;
    if (!isMainWorktree) {
      worktreeByBranch.set(wt.branch, wt);
    }
  }

  const standaloneMerged = [];
  const worktreeMergedClean = [];
  const skippedActiveWorktree = [];
  const skippedDirtyWorktree = [];
  const skippedUnmerged = [];
  const outsideScope = [];
  const isPidAliveFn = opts.isPidAlive ?? isPidAlive;

  for (const b of allBranches) {
    if (b.name === baseBranch || b.name === currentBranch) continue;
    if (!TEMP_BRANCH_RE.test(b.name)) {
      outsideScope.push(b);
      continue;
    }

    const isMerged = tryGit(rootDir, ["merge-base", "--is-ancestor", `refs/heads/${b.name}`, `refs/heads/${baseBranch}`]).ok;
    const wt = worktreeByBranch.get(b.name) ?? null;

    if (!isMerged) {
      skippedUnmerged.push({ ...b, worktreePath: wt?.path ?? null });
      continue;
    }

    if (!wt) {
      standaloneMerged.push(b);
      continue;
    }

    const existsOnDisk = fs.existsSync(wt.path);
    if (!existsOnDisk || wt.prunable) {
      worktreeMergedClean.push({ ...b, worktreePath: wt.path, worktreeState: "missing_or_prunable" });
      continue;
    }

    const activePids = inspectWorktreeActivePids(wt.path, isPidAliveFn);
    if (activePids.length > 0) {
      const pidSummary = activePids.map((h) => `${h.pid} (${h.file})`).join(", ");
      skippedActiveWorktree.push({
        ...b,
        worktreePath: wt.path,
        activePids,
        reason: `存在存活进程持有锁: ${pidSummary}`,
      });
      continue;
    }

    const wtStatus = tryGit(wt.path, ["status", "--porcelain=v1", "-uall"]);
    if (!wtStatus.ok) {
      skippedDirtyWorktree.push({ ...b, worktreePath: wt.path, reason: `无法读取 worktree 状态: ${wtStatus.error}` });
      continue;
    }
    const dirtyLines = wtStatus.out ? wtStatus.out.split(/\r?\n/).filter(Boolean) : [];
    if (dirtyLines.length > 0) {
      skippedDirtyWorktree.push({
        ...b,
        worktreePath: wt.path,
        reason: `存在 ${dirtyLines.length} 处未提交文件`,
      });
    } else {
      worktreeMergedClean.push({ ...b, worktreePath: wt.path, worktreeState: "clean" });
    }
  }

  return {
    baseBranch,
    currentBranch,
    standaloneMerged,
    worktreeMergedClean,
    skippedActiveWorktree,
    skippedDirtyWorktree,
    skippedUnmerged,
    outsideScope,
  };
}

export function executeBranchCleanup(rootDir = ROOT, opts = {}) {
  const apply = Boolean(opts.apply);
  const withWorktrees = Boolean(opts.withWorktrees);
  const plan = planBranchCleanup(rootDir, opts);

  const deletedBranches = [];
  const removedWorktrees = [];
  const errors = [];

  if (!apply) {
    return { applied: false, plan, deletedBranches, removedWorktrees, errors };
  }

  if (plan.currentBranch !== plan.baseBranch) {
    const currentLabel = !plan.currentBranch || plan.currentBranch === "HEAD" ? "(detached HEAD)" : plan.currentBranch;
    errors.push(
      `当前分支为「${currentLabel}」，并非基准分支「${plan.baseBranch}」；请先切回 ${plan.baseBranch}（git checkout ${plan.baseBranch}）后再执行 --apply，避免 git branch -d 因 HEAD 落后 ${plan.baseBranch} 留下删了 worktree 却留分支的半成品状态。`,
    );
    return { applied: false, plan, deletedBranches, removedWorktrees, errors };
  }

  for (const item of plan.standaloneMerged) {
    const res = tryGit(rootDir, ["branch", "-d", item.name]);
    if (res.ok) deletedBranches.push(item.name);
    else errors.push(`删除独立分支 ${item.name} 失败：${res.error}`);
  }

  if (withWorktrees) {
    let needsPrune = false;
    const readyToDeleteBranches = [];
    const isPidAliveFn = opts.isPidAlive ?? isPidAlive;
    for (const item of plan.worktreeMergedClean) {
      if (item.worktreeState === "missing_or_prunable") {
        needsPrune = true;
        readyToDeleteBranches.push(item);
      } else {
        const activePids = inspectWorktreeActivePids(item.worktreePath, isPidAliveFn);
        if (activePids.length > 0) {
          const pidSummary = activePids.map((h) => `${h.pid} (${h.file})`).join(", ");
          errors.push(`拒绝移除存在存活进程锁的 worktree ${item.worktreePath}：PID ${pidSummary}`);
          continue;
        }
        const rmRes = tryGit(rootDir, ["worktree", "remove", item.worktreePath]);
        if (!rmRes.ok) {
          errors.push(`移除干净 worktree ${item.worktreePath} 失败：${rmRes.error}`);
          continue;
        }
        removedWorktrees.push(item.worktreePath);
        readyToDeleteBranches.push(item);
      }
    }
    if (needsPrune) {
      const pruneRes = tryGit(rootDir, ["worktree", "prune"]);
      if (!pruneRes.ok) errors.push(`git worktree prune 失败：${pruneRes.error}`);
    }
    for (const item of readyToDeleteBranches) {
      const res = tryGit(rootDir, ["branch", "-d", item.name]);
      if (res.ok) deletedBranches.push(item.name);
      else errors.push(`删除已卸 worktree 分支 ${item.name} 失败：${res.error}`);
    }
  }

  return { applied: true, plan, deletedBranches, removedWorktrees, errors };
}

export function formatCleanupReport(result, opts = {}) {
  const { plan } = result;
  const lines = [];
  lines.push("========================================================");
  const blockedBeforeApply = !result.applied && result.errors.length > 0;
  lines.push(
    result.applied
      ? `临时分支安全清理结果（基准分支 ${plan.baseBranch}）`
      : blockedBeforeApply
        ? `临时分支安全清理已中止 [前置校验未通过，未做任何删除]（基准分支 ${plan.baseBranch}）`
        : `临时分支安全清理预检清单 [只读 DRY-RUN，未做任何删除]（基准分支 ${plan.baseBranch}）`,
  );
  lines.push("========================================================");

  lines.push(`\n1) 已合并进 ${plan.baseBranch} 且无 worktree 绑定（可直接 git branch -d）：${plan.standaloneMerged.length} 条`);
  for (const b of plan.standaloneMerged) {
    lines.push(`   - ${b.name} (${b.sha}, ${b.date})`);
  }

  lines.push(`\n2) 已合并进 ${plan.baseBranch} 且挂在干净/已失效旧 worktree 上：${plan.worktreeMergedClean.length} 条`);
  for (const b of plan.worktreeMergedClean) {
    lines.push(`   - ${b.name} (${b.sha}, ${b.date}) [${b.worktreeState}]`);
  }

  const skippedActiveWorktree = plan.skippedActiveWorktree ?? [];
  lines.push(`\n3) 保护跳过（未合并、脏 worktree 或存活进程锁，绝不自动删除）：${plan.skippedUnmerged.length + plan.skippedDirtyWorktree.length + skippedActiveWorktree.length} 条`);
  for (const b of plan.skippedUnmerged) {
    lines.push(`   - [未合并] ${b.name} (${b.sha}, ${b.date})`);
  }
  for (const b of skippedActiveWorktree) {
    lines.push(`   - [存活进程锁] ${b.name} (${b.reason}) -> ${b.worktreePath}`);
  }
  for (const b of plan.skippedDirtyWorktree) {
    lines.push(`   - [脏 worktree] ${b.name} (${b.reason}) -> ${b.worktreePath}`);
  }

  lines.push(`\n4) 范围外非临时分支（本脚本绝不触碰，仅列示参考）：${plan.outsideScope.length} 条`);
  for (const b of plan.outsideScope) {
    lines.push(`   - ${b.name} (${b.sha}, ${b.date})`);
  }

  if (result.applied) {
    lines.push("\n--- 执行摘要 ---");
    lines.push(`   - 已移除干净 worktree：${result.removedWorktrees.length} 个`);
    lines.push(`   - 已安全删除分支（git branch -d）：${result.deletedBranches.length} 条`);
    if (!opts.withWorktrees && plan.worktreeMergedClean.length > 0) {
      lines.push(`   - 提示：另有 ${plan.worktreeMergedClean.length} 条挂在旧 worktree 上未清理，确认后可追加 --with-worktrees。`);
    }
    if (result.errors.length > 0) {
      lines.push(`   - 失败项 (${result.errors.length})：`);
      for (const e of result.errors) lines.push(`     * ${e}`);
    }
  } else if (blockedBeforeApply) {
    lines.push(`\n--- 中止原因 (${result.errors.length}) ---`);
    for (const e of result.errors) lines.push(`   * ${e}`);
  } else {
    lines.push("\n--- 下一步（确认清单无误后再执行） ---");
    lines.push("   - 仅删无 worktree 的已合并分支：npm run branches:clean -- --apply");
    lines.push("   - 连同干净旧 worktree 一并清理：npm run branches:clean -- --apply --with-worktrees");
  }
  lines.push("========================================================");
  return lines.join("\n");
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const apply = process.argv.includes("--apply");
  const withWorktrees = process.argv.includes("--with-worktrees");
  const asJson = process.argv.includes("--json");
  const result = executeBranchCleanup(ROOT, { apply, withWorktrees });
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatCleanupReport(result, { withWorktrees }));
  }
  process.exit(result.errors.length > 0 ? 1 : 0);
}

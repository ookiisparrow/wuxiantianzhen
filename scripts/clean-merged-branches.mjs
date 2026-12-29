#!/usr/bin/env node
/**
 * Safe cleanup helper for merged temporary `subagent-*`, `swarm/*`, and `*-fork-YYYYMMDD-HHMM-<hex>` branches.
 *
 * Defaults to DRY-RUN (read-only listing). Never deletes unmerged branches,
 * never touches non-temp branches (`main`, `wip/*`, `legacy-*`, etc.), and
 * refuses to remove any linked worktree that contains uncommitted files or live lock PIDs.
 *
 * Usage:
 *   npm run branches:clean                                                # dry-run listing only
 *   npm run branches:clean -- --apply                                     # delete standalone merged temp branches
 *   npm run branches:clean -- --apply --with-worktrees                    # also remove clean merged worktrees (incl. detached), then delete branches
 *   npm run branches:clean -- --include-merged-prs --apply                # also delete local feature branches confirmed merged on GitHub (incl. squash)
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { inspectWorktreeActivePids, isPidAlive } from "./worktree-env.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TEMP_BRANCH_RE = /^(?:subagent-|swarm\/|[^/]+-fork-\d{8}-\d{4}-[0-9a-fA-F]+$)/;
export const FEATURE_BRANCH_RE = /^(?:feat|fix|chore|docs|refactor|perf|test)\//;

export function fetchMergedPrHeads(rootDir = ROOT) {
  try {
    const raw = execFileSync("gh", ["pr", "list", "--state", "merged", "--limit", "100", "--json", "headRefName,headRefOid"], {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const rows = JSON.parse(raw);
    const map = new Map();
    for (const r of Array.isArray(rows) ? rows : []) {
      const name = typeof r?.headRefName === "string" ? r.headRefName.trim() : "";
      const oid = typeof r?.headRefOid === "string" ? r.headRefOid.trim().toLowerCase() : "";
      if (!name || !/^[0-9a-f]{40}$/.test(oid)) continue;
      if (!map.has(name)) map.set(name, new Set());
      map.get(name).add(oid);
    }
    return map;
  } catch (err) {
    console.warn(`[branches:clean] 读取已合入 PR 列表失败（跳过 --include-merged-prs）：${String(err)}`);
    return new Map();
  }
}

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
      current = { path: line.slice("worktree ".length).trim(), head: null, branch: null, detached: false, prunable: false };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (current && line.startsWith("branch refs/heads/")) {
      current.branch = line.slice("branch refs/heads/".length).trim();
    } else if (current && line === "detached") {
      current.detached = true;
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
    "--format=%(refname:short)\t%(objectname)\t%(objectname:short)\t%(committerdate:short)",
    "refs/heads",
  ]);
  const allBranches = refsRes.ok && refsRes.out
    ? refsRes.out
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [name, fullSha, sha, date] = line.split("\t");
          return { name, fullSha: (fullSha ?? "").toLowerCase(), sha, date };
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
  const detachedWorktreeClean = [];
  const skippedActiveWorktree = [];
  const skippedDirtyWorktree = [];
  const skippedUnmerged = [];
  const outsideScope = [];
  const isPidAliveFn = opts.isPidAlive ?? isPidAlive;
  const mergedPrHeads = opts.mergedPrHeads instanceof Map
    ? opts.mergedPrHeads
    : opts.includeMergedPrs
      ? fetchMergedPrHeads(rootDir)
      : null;

  for (const b of allBranches) {
    if (b.name === baseBranch || b.name === currentBranch) continue;
    const isTempBranch = TEMP_BRANCH_RE.test(b.name);
    const prOids = mergedPrHeads && FEATURE_BRANCH_RE.test(b.name) ? mergedPrHeads.get(b.name) : null;
    if (!isTempBranch && !prOids) {
      outsideScope.push(b);
      continue;
    }

    const isAncestor = tryGit(rootDir, ["merge-base", "--is-ancestor", `refs/heads/${b.name}`, `refs/heads/${baseBranch}`]).ok;
    let matchesMergedPrHead = false;
    if (!isAncestor && prOids) {
      for (const oid of prOids) {
        const cleanOid = String(oid).trim().toLowerCase();
        if (!cleanOid) continue;
        if (b.fullSha === cleanOid || tryGit(rootDir, ["merge-base", "--is-ancestor", `refs/heads/${b.name}`, cleanOid]).ok) {
          matchesMergedPrHead = true;
          break;
        }
      }
    }
    const isMerged = isAncestor || matchesMergedPrHead;
    const wt = worktreeByBranch.get(b.name) ?? null;
    const entry = { ...b, forceDelete: !isAncestor && matchesMergedPrHead };

    if (!isMerged) {
      skippedUnmerged.push({ ...entry, worktreePath: wt?.path ?? null });
      continue;
    }

    if (!wt) {
      standaloneMerged.push(entry);
      continue;
    }

    const existsOnDisk = fs.existsSync(wt.path);
    if (!existsOnDisk || wt.prunable) {
      worktreeMergedClean.push({ ...entry, worktreePath: wt.path, worktreeState: "missing_or_prunable" });
      continue;
    }

    const activePids = inspectWorktreeActivePids(wt.path, isPidAliveFn);
    if (activePids.length > 0) {
      const pidSummary = activePids.map((h) => `${h.pid} (${h.file})`).join(", ");
      skippedActiveWorktree.push({
        ...entry,
        worktreePath: wt.path,
        activePids,
        reason: `存在存活进程持有锁: ${pidSummary}`,
      });
      continue;
    }

    const wtStatus = tryGit(wt.path, ["status", "--porcelain=v1", "-uall"]);
    if (!wtStatus.ok) {
      skippedDirtyWorktree.push({ ...entry, worktreePath: wt.path, reason: `无法读取 worktree 状态: ${wtStatus.error}` });
      continue;
    }
    const dirtyLines = wtStatus.out ? wtStatus.out.split(/\r?\n/).filter(Boolean) : [];
    if (dirtyLines.length > 0) {
      skippedDirtyWorktree.push({
        ...entry,
        worktreePath: wt.path,
        reason: `存在 ${dirtyLines.length} 处未提交文件`,
      });
    } else {
      worktreeMergedClean.push({ ...entry, worktreePath: wt.path, worktreeState: "clean" });
    }
  }

  for (const wt of worktrees) {
    if (!wt.detached || wt.branch) continue;
    const isMainWorktree = fs.existsSync(wt.path) && fs.realpathSync(wt.path) === rootReal;
    if (isMainWorktree) continue;
    const sha = (wt.head ?? "").slice(0, 7);
    const isAncestor = wt.head ? tryGit(rootDir, ["merge-base", "--is-ancestor", wt.head, `refs/heads/${baseBranch}`]).ok : false;
    if (!isAncestor) continue;
    const existsOnDisk = fs.existsSync(wt.path);
    if (!existsOnDisk || wt.prunable) {
      detachedWorktreeClean.push({ name: `(detached:${sha})`, sha, worktreePath: wt.path, worktreeState: "missing_or_prunable" });
      continue;
    }
    const activePids = inspectWorktreeActivePids(wt.path, isPidAliveFn);
    if (activePids.length > 0) {
      const pidSummary = activePids.map((h) => `${h.pid} (${h.file})`).join(", ");
      skippedActiveWorktree.push({ name: `(detached:${sha})`, sha, worktreePath: wt.path, activePids, reason: `存在存活进程持有锁: ${pidSummary}` });
      continue;
    }
    const gitDirRes = tryGit(wt.path, ["rev-parse", "--git-dir"]);
    if (!gitDirRes.ok || !gitDirRes.out) {
      skippedDirtyWorktree.push({
        name: `(detached:${sha})`,
        sha,
        worktreePath: wt.path,
        reason: `无法解析 worktree gitdir: ${gitDirRes.error || "empty output"}`,
      });
      continue;
    }
    const wtGitDir = path.isAbsolute(gitDirRes.out) ? gitDirRes.out : path.resolve(wt.path, gitDirRes.out);
    if (fs.existsSync(path.join(wtGitDir, "BISECT_LOG"))) {
      skippedDirtyWorktree.push({
        name: `(detached:${sha})`,
        sha,
        worktreePath: wt.path,
        reason: "存在进行中的 git bisect（BISECT_LOG）",
      });
      continue;
    }
    const wtStatus = tryGit(wt.path, ["status", "--porcelain=v1", "-uall", "--ignored"]);
    const dirtyLines = wtStatus.ok && wtStatus.out ? wtStatus.out.split(/\r?\n/).filter(Boolean) : [];
    if (!wtStatus.ok || dirtyLines.length > 0) {
      skippedDirtyWorktree.push({
        name: `(detached:${sha})`,
        sha,
        worktreePath: wt.path,
        reason: wtStatus.ok ? `存在 ${dirtyLines.length} 处未提交或被忽略本地文件` : `无法读取 worktree 状态: ${wtStatus.error}`,
      });
    } else {
      detachedWorktreeClean.push({ name: `(detached:${sha})`, sha, worktreePath: wt.path, worktreeState: "clean" });
    }
  }

  return {
    baseBranch,
    currentBranch,
    standaloneMerged,
    worktreeMergedClean,
    detachedWorktreeClean,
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
    const res = tryGit(rootDir, ["branch", item.forceDelete ? "-D" : "-d", item.name]);
    if (res.ok) deletedBranches.push(item.name);
    else errors.push(`删除独立分支 ${item.name} 失败：${res.error}`);
  }

  if (withWorktrees) {
    let needsPrune = false;
    const readyToDeleteBranches = [];
    const isPidAliveFn = opts.isPidAlive ?? isPidAlive;
    for (const item of [...plan.worktreeMergedClean, ...(plan.detachedWorktreeClean ?? [])]) {
      const isDetached = !item.date && String(item.name).startsWith("(detached:");
      if (item.worktreeState === "missing_or_prunable") {
        needsPrune = true;
        if (!isDetached) readyToDeleteBranches.push(item);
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
        if (!isDetached) readyToDeleteBranches.push(item);
      }
    }
    if (needsPrune) {
      const pruneRes = tryGit(rootDir, ["worktree", "prune"]);
      if (!pruneRes.ok) errors.push(`git worktree prune 失败：${pruneRes.error}`);
    }
    for (const item of readyToDeleteBranches) {
      const res = tryGit(rootDir, ["branch", item.forceDelete ? "-D" : "-d", item.name]);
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

  const detachedClean = plan.detachedWorktreeClean ?? [];
  lines.push(`\n2) 已合并进 ${plan.baseBranch} 且挂在干净/已失效旧 worktree 上：${plan.worktreeMergedClean.length + detachedClean.length} 条`);
  for (const b of plan.worktreeMergedClean) {
    lines.push(`   - ${b.name} (${b.sha}, ${b.date}) [${b.worktreeState}]`);
  }
  for (const d of detachedClean) {
    lines.push(`   - ${d.name} [${d.worktreeState}] -> ${d.worktreePath}`);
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
  let cli;
  try {
    cli = parseArgs({
      args: process.argv.slice(2),
      options: {
        apply: { type: "boolean", default: false },
        "with-worktrees": { type: "boolean", default: false },
        "include-merged-prs": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (err) {
    console.error(`[branches:clean] Invalid CLI arguments: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const apply = Boolean(cli.values.apply);
  const withWorktrees = Boolean(cli.values["with-worktrees"]);
  const includeMergedPrs = Boolean(cli.values["include-merged-prs"]);
  const asJson = Boolean(cli.values.json);
  const result = executeBranchCleanup(ROOT, { apply, withWorktrees, includeMergedPrs });
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatCleanupReport(result, { withWorktrees }));
  }
  process.exit(result.errors.length > 0 ? 1 : 0);
}

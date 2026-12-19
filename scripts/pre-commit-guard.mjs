#!/usr/bin/env node
/**
 * Git pre-commit verification guard.
 * Compares the exact staged tree being committed (`git write-tree`, respecting
 * Git's `GIT_INDEX_FILE` for `-a` / partial path commits) against the verified
 * tree recorded in `.local-dev/verify-receipt.json`.
 */
import {
  REQUIRED_VERIFY_STEPS,
  ROOT,
  computeStagedTreeHash,
  computeWorktreeState,
  isMainModule,
  resolveGitToplevel,
  validateVerifyReceiptIntegrity,
} from "./verify-receipt.mjs";

export function checkPreCommitTree(rootDir = ROOT) {
  const staged = computeStagedTreeHash(rootDir);
  if (!staged.ok || !staged.treeHash) {
    return {
      ok: false,
      status: "git_error",
      reason: staged.error ?? "无法计算暂存区代码树哈希",
      stagedTreeHash: null,
      verifiedTreeHash: null,
    };
  }

  const integrity = validateVerifyReceiptIntegrity(rootDir);
  if (!integrity.ok || !integrity.receipt) {
    return {
      ok: false,
      status: integrity.status,
      reason: integrity.reason,
      stagedTreeHash: staged.treeHash,
      verifiedTreeHash: null,
    };
  }

  const verifiedTreeHash = integrity.receipt.verifiedTreeHash;
  if (staged.treeHash === verifiedTreeHash) {
    return {
      ok: true,
      status: "matched_tree",
      reason: `暂存区代码树 (${staged.treeHash.slice(0, 7)}) 与 ${REQUIRED_VERIFY_STEPS.length}/${REQUIRED_VERIFY_STEPS.length} 全绿 verify 回执完全一致`,
      stagedTreeHash: staged.treeHash,
      verifiedTreeHash,
    };
  }

  const worktree = computeWorktreeState(rootDir);
  if (worktree.ok && worktree.worktreeTreeHash === verifiedTreeHash) {
    return {
      ok: false,
      status: "staged_differs_from_verified_worktree",
      reason:
        "暂存区内容与已验证的工作区不一致（可能存在局部暂存、旧索引内容或漏暂存新文件）；请先 `git add -A` 提交完整已验工作区，或仅保留待提交改动后重跑 `npm run verify`。",
      stagedTreeHash: staged.treeHash,
      verifiedTreeHash,
    };
  }

  return {
    ok: false,
    status: "stale_after_edit",
    reason: "上次 `npm run verify` 后代码内容已发生变化（或尚未对当前改动跑过验证），请先运行 `npm run verify` 后再提交。",
    stagedTreeHash: staged.treeHash,
    verifiedTreeHash,
  };
}

if (isMainModule(import.meta.url)) {
  const repoRoot = resolveGitToplevel(process.cwd()) ?? ROOT;
  const result = checkPreCommitTree(repoRoot);
  if (!result.ok) {
    console.error(`\n[pre-commit] 提交已拦截（${result.status}）：${result.reason}`);
    console.error(`请先运行 \`npm run verify\`，确认全部 ${REQUIRED_VERIFY_STEPS.length} 道门禁通过后再提交。\n`);
    process.exit(1);
  }
  console.log(`[pre-commit] OK — ${result.reason}，放行提交。`);
  process.exit(0);
}

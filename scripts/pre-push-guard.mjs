#!/usr/bin/env node
/**
 * Git pre-push verification guard.
 * Reads pushed refs from stdin (`<local_ref> <local_sha> <remote_ref> <remote_sha>`)
 * and blocks pushing any commit that lacks a valid, clean-worktree verify receipt
 * produced by `npm run verify`.
 */
import { spawnSync } from "node:child_process";
import tty from "node:tty";
import { parseArgs } from "node:util";
import { ROOT, evaluateVerifyReceipt, isMainModule, resolveCommitSha } from "./verify-receipt.mjs";

const ZERO_SHA = "0000000000000000000000000000000000000000";
const PROTECTED_REMOTE_REFS = new Set(["refs/heads/main", "refs/heads/master"]);

export function isProtectedRemoteRef(remoteRef) {
  return PROTECTED_REMOTE_REFS.has(String(remoteRef ?? "").trim());
}

export function parsePrePushLines(stdinText) {
  const refs = [];
  for (const rawLine of stdinText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    refs.push({
      localRef: parts[0],
      localSha: parts[1],
      remoteRef: parts[2],
      remoteSha: parts[3],
    });
  }
  return refs;
}

export function checkBaseMergeConflict(rootDir, localSha, opts = {}) {
  const env = opts.env ?? process.env;
  const rawBase = String(opts.baseRef ?? env?.WXTZ_PUSH_BASE_REF ?? "").trim();
  let baseRef = rawBase;
  let baseSha = null;
  if (rawBase) {
    baseSha = resolveCommitSha(rootDir, rawBase);
    if (!baseSha) {
      return {
        conflict: true,
        status: "invalid_push_base_ref",
        baseRef: rawBase,
        baseSha: null,
        reason: `无法解析 WXTZ_PUSH_BASE_REF 指定的基准分支 "${rawBase}"；请先执行 git fetch origin 并确认基准分支存在`,
      };
    }
  } else {
    baseSha = resolveCommitSha(rootDir, "refs/remotes/origin/main");
    if (!baseSha) return { conflict: false, baseRef: null, baseSha: null };
    baseRef = "refs/remotes/origin/main";
  }
  if (baseSha === localSha) return { conflict: false, baseRef, baseSha };
  const mergeRes = spawnSync("git", ["merge-tree", "--write-tree", baseSha, localSha], {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (mergeRes.status === 0) return { conflict: false, baseRef, baseSha };
  if (mergeRes.status === 1) {
    const mergeTarget = baseRef === "refs/remotes/origin/main" ? "origin/main" : baseRef;
    return {
      conflict: true,
      status: "base_merge_conflict",
      baseRef,
      baseSha,
      reason: `推送提交与基准分支 ${baseRef} (${baseSha.slice(0, 7)}) 存在合并冲突（GitHub 将标记 PR 为 CONFLICTING 且不会触发 pull_request CI）；请先执行 git fetch origin && git merge ${mergeTarget}（堆叠 PR 可设 WXTZ_PUSH_BASE_REF=origin/<base>）解决冲突并重跑 npm run verify 后再推送`,
    };
  }
  return { conflict: false, baseRef, baseSha };
}

export function checkPrePushRefs(rootDir, refs, opts = {}) {
  const allowProtectedBranch = Boolean(opts.allowProtectedBranch);
  const checked = [];
  const failures = [];
  const nonDeletes = [];

  for (const ref of refs) {
    if (!allowProtectedBranch && isProtectedRemoteRef(ref.remoteRef)) {
      failures.push({
        ref: ref.remoteRef,
        localSha: ref.localSha || ZERO_SHA,
        status: "protected_branch",
        reason: `禁止直推或删除受保护分支 ${ref.remoteRef}，请推送特性分支并通过 PR 过 CI 后合入`,
      });
      continue;
    }
    if (ref.localSha && ref.localSha !== ZERO_SHA) {
      nonDeletes.push(ref);
    }
  }

  if (nonDeletes.length === 0) {
    return { ok: failures.length === 0, checked, failures };
  }

  for (const ref of nonDeletes) {
    const resolvedCommit = resolveCommitSha(rootDir, ref.localSha);
    if (!resolvedCommit) {
      failures.push({
        ref: ref.localRef,
        localSha: ref.localSha,
        reason: `无法解析推送对象 ${ref.localSha} 对应的提交`,
      });
      continue;
    }

    const evalRes = evaluateVerifyReceipt(rootDir, { targetCommit: resolvedCommit });
    checked.push({
      ref: ref.localRef,
      commit: resolvedCommit,
      okForPush: evalRes.okForPush,
      status: evalRes.status,
      reason: evalRes.reason,
    });
    if (!evalRes.okForPush) {
      failures.push({
        ref: ref.localRef,
        localSha: resolvedCommit,
        status: evalRes.status,
        reason: evalRes.reason,
      });
    } else if (!String(ref.remoteRef ?? "").startsWith("refs/tags/")) {
      const conflictRes = checkBaseMergeConflict(rootDir, resolvedCommit, opts);
      if (conflictRes.conflict) {
        failures.push({
          ref: ref.localRef,
          localSha: resolvedCommit,
          status: conflictRes.status,
          reason: conflictRes.reason,
        });
      }
    }
  }

  return { ok: failures.length === 0, checked, failures };
}

async function readStdinText() {
  if (tty.isatty(0)) return "";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: { "check-head": { type: "boolean", default: false } },
    strict: true,
    allowPositionals: true,
  });
  const checkHeadMode = values["check-head"];
  if (checkHeadMode && positionals.length > 0) {
    console.error(`[pre-push] FAILED — --check-head 不接受位置参数：${positionals.join(" ")}`);
    process.exit(1);
  }
  let refs;
  if (checkHeadMode) {
    const head = resolveCommitSha(ROOT, "HEAD");
    if (!head) {
      console.error("[pre-push] FAILED — 无法解析当前 HEAD。");
      process.exit(1);
    }
    refs = [{ localRef: "HEAD", localSha: head, remoteRef: "refs/heads/main", remoteSha: ZERO_SHA }];
  } else {
    refs = parsePrePushLines(await readStdinText());
  }

  const result = checkPrePushRefs(ROOT, refs, { allowProtectedBranch: checkHeadMode });
  if (!result.ok) {
    console.error("\n[pre-push] 推送已拦截：");
    for (const f of result.failures) {
      console.error(`  - ${f.ref} (${String(f.localSha || ZERO_SHA).slice(0, 7)}): ${f.reason}`);
    }
    if (result.failures.some((f) => f.status !== "protected_branch" && f.status !== "base_merge_conflict")) {
      console.error("\n请先提交并保持干净工作区，执行以下两条命令后再推送：");
      console.error("  1) npm run verify");
      console.error("  2) git push\n");
    }
    process.exit(1);
  }

  if (result.checked.length > 0) {
    const first = result.checked[0];
    console.log(`[pre-push] OK — 提交 ${first.commit.slice(0, 7)} 已具备有效全绿 verify 回执，放行推送。`);
  }
  process.exit(0);
}

if (isMainModule(import.meta.url)) {
  void main();
}

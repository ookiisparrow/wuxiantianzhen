#!/usr/bin/env node
/**
 * Git pre-push verification guard.
 * Reads pushed refs from stdin (`<local_ref> <local_sha> <remote_ref> <remote_sha>`)
 * and blocks pushing any commit that lacks a valid, clean-worktree verify receipt
 * produced by `npm run verify`.
 */
import tty from "node:tty";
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
  const checkHeadMode = process.argv.includes("--check-head");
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
    if (result.failures.some((f) => f.status !== "protected_branch")) {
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

#!/usr/bin/env node
/**
 * Git pre-push verification guard.
 * Reads pushed refs from stdin (`<local_ref> <local_sha> <remote_ref> <remote_sha>`)
 * and blocks pushing any commit that lacks a valid, clean-worktree verify receipt
 * produced by `npm run verify`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, evaluateVerifyReceipt, resolveCommitSha } from "./verify-receipt.mjs";

const ZERO_SHA = "0000000000000000000000000000000000000000";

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

export function checkPrePushRefs(rootDir, refs) {
  const nonDeletes = refs.filter((r) => r.localSha && r.localSha !== ZERO_SHA);
  if (nonDeletes.length === 0) {
    return { ok: true, checked: [], failures: [] };
  }

  const checked = [];
  const failures = [];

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

function readStdinSync() {
  if (process.stdin.isTTY) return "";
  return fs.readFileSync(0, "utf8");
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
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
    refs = parsePrePushLines(readStdinSync());
  }

  const result = checkPrePushRefs(ROOT, refs);
  if (!result.ok) {
    console.error("\n[pre-push] 推送已拦截：待推送提交未通过本地防造假 verify 回执校验。");
    for (const f of result.failures) {
      console.error(`  - ${f.ref} (${f.localSha.slice(0, 7)}): ${f.reason}`);
    }
    console.error("\n请先提交并保持干净工作区，执行以下两条命令后再推送：");
    console.error("  1) npm run verify");
    console.error("  2) git push\n");
    process.exit(1);
  }

  if (result.checked.length > 0) {
    const first = result.checked[0];
    console.log(`[pre-push] OK — 提交 ${first.commit.slice(0, 7)} 已具备有效全绿 verify 回执，放行推送。`);
  }
  process.exit(0);
}

#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_TIMEOUT,
  collectDiffContext,
  isExcludedReviewFilePath,
  isHighRiskFilesSummary,
  isThirdPartyQuotaError,
  resolveReviewerRouting,
  runReviewChunks,
} from "./ai-review.mjs";
import {
  decideLocalClaudeReview,
  hasReviewableCodeChanges,
  isCloudDevboxEnv,
  probeAgyClaudeQuota,
} from "./ai-review-quota.mjs";
import {
  DEFAULT_CLAUDE_REVIEW_MODEL,
  evaluateAiReviewReceiptForCommit,
  isGenuineClaudePassReceipt,
  writeArchivedCommitAiReviewReceipt,
} from "./ai-review-receipt.mjs";
import {
  invokeAgyReviewChunk,
  invokeClaudeReviewChunk,
  makeRunnerError,
  resolveActiveRunner,
} from "./ai-review-runner.mjs";

export { isCloudDevboxEnv };
import { validatePrMetadata } from "./check-pr-metadata.mjs";
import {
  evaluateRemoteCheckRuns,
  loadRequiredCiChecks,
  parseGithubOwnerRepo,
  resolveGhBinary,
} from "./check-remote-ci.mjs";
import {
  CHECK_RUN_STATE_EXTERNAL_ID_PREFIX,
  GITHUB_ACTIONS_APP_ID,
  GITHUB_ACTIONS_APP_SLUG,
  evaluateOwnerArbitrationComments,
  extractReviewStateEnvelopeFromCommentBody,
  isTrustedGithubActionsBotComment,
  timingSafeEqualHex,
} from "./ci-ai-review.mjs";
import {
  classifyPrActorAndBranch,
  isTerritorySAllowedPath,
  loadStitchTerritoryConfig,
} from "./check-stitch-territory.mjs";
import { CrossWorktreeLockTimeoutError, resolveGitCommonLockPath, withCrossWorktreeLock } from "./run-verify.mjs";
import { isMainModule, resolveCommitSha, resolveGitToplevel } from "./verify-receipt.mjs";

export const DEEPSEEK_CHECK_RUN_NAME = "AI PR 自动审查（Advisory）";

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const FORMAL_SYNC_COMMIT_DIFF_RE = /^\+(?!\+\+)[ \t]*export[ \t]+const[ \t]+SYNC_COMMIT[ \t]*=/m;
const DEEPSEEK_HEADING_RE = /^### AI PR Review — (PASS|WARN|PASS_WITH_ARBITRATION)\s*$/m;
const DEEPSEEK_META_RE =
  /^- model=`([^`]+)` \| chunks=(\d+)\/(\d+) \| truncatedBytes=(\d+) \| blockers=(\d+) \| warnings=(\d+) \| downgraded=(\d+)(?: \| arbitratedBlockers=(\d+))? \| commit=`([0-9a-f]{7,40})`\s*$/m;
const DEEPSEEK_CAPPED_NOTE_RE = /exceeded `--max-chunks` cap/i;

export function detectFormalSyncCommitAdvance(diffText) {
  return FORMAL_SYNC_COMMIT_DIFF_RE.test(String(diffText ?? ""));
}

export function buildWarningTriageHint({ claudeWarnings = 0, deepseekWarnings = 0 } = {}) {
  const claudeCount = Number.isFinite(Number(claudeWarnings)) ? Math.max(0, Math.trunc(Number(claudeWarnings))) : 0;
  const deepseekCount = Number.isFinite(Number(deepseekWarnings)) ? Math.max(0, Math.trunc(Number(deepseekWarnings))) : 0;
  if (claudeCount === 0 && deepseekCount === 0) return null;
  const parts = [];
  if (claudeCount > 0) parts.push(`Claude=${claudeCount}`);
  if (deepseekCount > 0) parts.push(`DeepSeek=${deepseekCount}`);
  return `非阻断提醒：双审含 warning（${parts.join("、")}）；请逐条核实，真实遗留查重后建 GitHub Issue 跟踪，分片误报与纯风格 Nit 不建 Issue。`;
}

function pickLatestById(items) {
  let chosen = null;
  for (const item of items) {
    if (!chosen) {
      chosen = item;
      continue;
    }
    const curId = Number(item?.id ?? 0);
    const prevId = Number(chosen?.id ?? -1);
    if (curId >= prevId) {
      chosen = item;
    }
  }
  return chosen;
}

export function evaluateDeepseekPrComment({
  comments,
  headSha,
  checkRuns,
  rootDir = null,
  allowArbitration = true,
  verifyBlobInCommit = null,
}) {
  const normalizedHead = String(headSha ?? "").trim().toLowerCase();
  if (!FULL_SHA_RE.test(normalizedHead)) {
    return { ok: false, reason: `非法 PR HEAD SHA：${String(headSha)}` };
  }

  const dsRuns = (Array.isArray(checkRuns) ? checkRuns : []).filter((run) => {
    if (!run || run.name !== DEEPSEEK_CHECK_RUN_NAME) return false;
    if (run.app !== undefined && run.app !== null) {
      if (run.app.slug && run.app.slug !== GITHUB_ACTIONS_APP_SLUG) return false;
      if (run.app.id !== undefined && run.app.id !== null && Number(run.app.id) !== GITHUB_ACTIONS_APP_ID) return false;
    }
    return true;
  });
  const latestDsRun = pickLatestById(dsRuns);
  if (!latestDsRun) {
    return { ok: false, reason: `缺少远端 DeepSeek 审查任务 "${DEEPSEEK_CHECK_RUN_NAME}"` };
  }
  if (latestDsRun.status !== "completed") {
    return { ok: false, reason: `远端 DeepSeek 审查任务仍在运行中 (${String(latestDsRun.status)})` };
  }
  if (latestDsRun.conclusion !== "success") {
    return { ok: false, reason: `远端 DeepSeek 审查任务未成功 (${String(latestDsRun.conclusion)})` };
  }

  const botComments = (Array.isArray(comments) ? comments : []).filter((c) => isTrustedGithubActionsBotComment(c));
  const latestComment = pickLatestById(botComments);
  if (!latestComment) {
    return {
      ok: false,
      reason: "未找到 github-actions[bot] 发布的 DeepSeek AI PR Review 评论（拒绝非 Bot 伪造评论）",
    };
  }

  const body = latestComment.body;
  if (DEEPSEEK_CAPPED_NOTE_RE.test(body)) {
    return { ok: false, reason: "DeepSeek 审查存在超过 --max-chunks 上限未审的分片" };
  }

  const headingMatch = DEEPSEEK_HEADING_RE.exec(body);
  if (!headingMatch) {
    return { ok: false, reason: "DeepSeek 审查结果不是 PASS、WARN 或 PASS_WITH_ARBITRATION（阻断、报错或跳过）" };
  }
  const verdict = headingMatch[1];
  if (verdict === "PASS_WITH_ARBITRATION" && !allowArbitration) {
    return { ok: false, reason: "Stitch 自动合入仅接受原生 DeepSeek PASS 或 WARN，拒绝人工仲裁 PASS_WITH_ARBITRATION" };
  }

  const metaMatch = DEEPSEEK_META_RE.exec(body);
  if (!metaMatch) {
    return { ok: false, reason: "DeepSeek 审查评论缺少合法的模型/分片/commit 元数据行" };
  }

  const model = metaMatch[1];
  const reviewedChunks = Number(metaMatch[2]);
  const totalChunks = Number(metaMatch[3]);
  const truncatedBytes = Number(metaMatch[4]);
  const blockers = Number(metaMatch[5]);
  const warnings = Number(metaMatch[6]);
  const downgraded = Number(metaMatch[7]);
  const arbitratedBlockers = metaMatch[8] !== undefined ? Number(metaMatch[8]) : 0;
  const commitPrefix = metaMatch[9].toLowerCase();

  const modelTokens = model
    .split("+")
    .map((s) => s.trim())
    .filter(Boolean);
  if (modelTokens.length === 0 || !modelTokens.every((m) => /^deepseek-/i.test(m))) {
    return { ok: false, reason: `远端审查模型不是 DeepSeek（实得：${model}）` };
  }
  if (!Number.isInteger(reviewedChunks) || !Number.isInteger(totalChunks) || reviewedChunks < 1 || reviewedChunks !== totalChunks) {
    return { ok: false, reason: `DeepSeek 审查分片不完整（chunks=${String(metaMatch[2])}/${String(metaMatch[3])}）` };
  }
  if (truncatedBytes !== 0) {
    return { ok: false, reason: `DeepSeek 审查 diff 被截断（truncatedBytes=${truncatedBytes}）` };
  }
  if (blockers !== 0) {
    return { ok: false, reason: `DeepSeek 审查存在 ${blockers} 个 blocker` };
  }
  const consistentCounts =
    (verdict === "PASS" && warnings === 0 && arbitratedBlockers === 0) ||
    (verdict === "WARN" && warnings > 0 && arbitratedBlockers === 0) ||
    (verdict === "PASS_WITH_ARBITRATION" && Number.isInteger(arbitratedBlockers) && arbitratedBlockers >= 1);
  if (!consistentCounts) {
    return {
      ok: false,
      reason: `DeepSeek 审查结论 ${verdict} 与 warnings=${warnings}、arbitratedBlockers=${arbitratedBlockers} 不一致`,
    };
  }
  if (!normalizedHead.startsWith(commitPrefix)) {
    return {
      ok: false,
      reason: `DeepSeek 审查评论对应提交 ${commitPrefix} 与当前 PR HEAD ${normalizedHead.slice(0, 7)} 不一致`,
    };
  }

  const rawExternalId = String(latestDsRun.external_id ?? "").trim();
  const checkStateSha = rawExternalId.startsWith(CHECK_RUN_STATE_EXTERNAL_ID_PREFIX)
    ? rawExternalId.slice(CHECK_RUN_STATE_EXTERNAL_ID_PREFIX.length).trim().toLowerCase()
    : "";
  if (checkStateSha && checkStateSha !== "none") {
    const envForCheck = extractReviewStateEnvelopeFromCommentBody(body);
    if (!envForCheck || !timingSafeEqualHex(envForCheck.sha256, checkStateSha)) {
      return {
        ok: false,
        reason: "DeepSeek 审查评论内嵌状态摘要与 GitHub Actions Check Run external_id 不一致（拒绝篡改或伪造评论）",
      };
    }
  }

  if (verdict === "PASS_WITH_ARBITRATION") {
    const arbEval = evaluateOwnerArbitrationComments(comments, {
      headSha: normalizedHead,
      rootDir,
      verifyBlobInCommit,
    });
    if (!arbEval.ok || arbEval.acceptedByFindingId.size < arbitratedBlockers) {
      return {
        ok: false,
        reason: `PASS_WITH_ARBITRATION 缺少匹配当前 40 位 HEAD 的合法 OWNER /wxtz-arbitrate 证据评论（需 >= ${arbitratedBlockers} 条，实得 ${arbEval.acceptedByFindingId.size} 条）`,
      };
    }
    const envelope = extractReviewStateEnvelopeFromCommentBody(body);
    if (!envelope) {
      return {
        ok: false,
        reason: "PASS_WITH_ARBITRATION 评论缺少与可见正文严格一致的 v2 内嵌审查状态",
      };
    }
    const embeddedState = envelope.state;
    const stateHead = String(embeddedState.headSha ?? "").trim().toLowerCase();
    if (!FULL_SHA_RE.test(stateHead) || stateHead !== normalizedHead) {
      return {
        ok: false,
        reason: `DeepSeek 仲裁评论内嵌状态提交 (${stateHead.slice(0, 7) || "invalid"}) 与当前 40 位 PR HEAD ${normalizedHead.slice(0, 7)} 不一致`,
      };
    }
    const stateBlockerIds = (embeddedState.baseFindings ?? [])
      .filter((f) => f && f.severity === "blocker" && typeof f.findingId === "string")
      .map((f) => `F-${f.findingId.slice(2).toLowerCase()}`);
    if (
      stateBlockerIds.length !== arbitratedBlockers ||
      stateBlockerIds.some((fid) => !arbEval.acceptedByFindingId.has(fid))
    ) {
      return {
        ok: false,
        reason: "PASS_WITH_ARBITRATION 内嵌 blocker 清单未被 OWNER /wxtz-arbitrate 完整覆盖",
      };
    }
  }

  return {
    ok: true,
    status: verdict.toLowerCase(),
    model,
    reviewedChunks,
    totalChunks,
    warnings,
    downgraded,
    arbitratedBlockers,
    commitPrefix,
    commentId: latestComment.id ?? null,
  };
}

function defaultAutoClaudeRunner({
  rootDir,
  diffContext,
  model,
  effort,
  highRiskChunksOnly,
  agyBin = "agy",
  claudeBin = "claude",
  timeout = DEFAULT_TIMEOUT,
  env = process.env,
}) {
  const activeRunner = resolveActiveRunner({
    runner: "auto",
    agyBin,
    claudeBin,
    env,
  });
  if (activeRunner.runner === "none") {
    return makeRunnerError(activeRunner.reason, "");
  }
  const absSchemaPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "ai-review-schema.json");
  const routing = resolveReviewerRouting({
    model,
    effort,
    explicitEffort: true,
    fallbackOnQuota: false,
    highRisk: isHighRiskFilesSummary(diffContext.filesSummary),
  });
  const invoke = () =>
    runReviewChunks(diffContext, {
      routing,
      highRiskChunksOnly,
      fallbackOnQuota: false,
      invokeChunk(prompt, _chunk, chunkRouting = routing) {
        if (activeRunner.runner === "claude") {
          return invokeClaudeReviewChunk({
            claudeBin: activeRunner.bin,
            rootDir,
            absSchemaPath,
            timeout,
            modelArg: chunkRouting.modelArg,
            effort: chunkRouting.effort,
            prompt,
            env,
          });
        }
        return invokeAgyReviewChunk({
          agyBin: activeRunner.bin,
          rootDir,
          absSchemaPath,
          timeout,
          modelArg: chunkRouting.modelArg,
          effort: chunkRouting.effort,
          prompt,
        });
      },
    });
  let verdict = invoke();
  if (verdict?.kind === "runner_error" && !isThirdPartyQuotaError(verdict)) {
    verdict = invoke();
  }
  if (verdict?.kind === "reviewed" && verdict.meta) {
    verdict.meta.runner = activeRunner.runner;
  }
  return verdict;
}

export function parsePrMergeArgs(argv) {
  const opts = {
    prNumber: null,
    dryRun: false,
    json: false,
    requestedMethod: null,
    claudeReceiptPath: null,
    requireClaude: false,
    skipAutoClaude: false,
    cloudDeepseekOnly: false,
    autoUpdateBehind: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--admin" || arg.startsWith("--admin=")) {
      throw new Error("禁止使用 --admin 参数；请等待必填 CI 与第三方大模型审查全部通过。");
    } else if (arg === "--rebase") {
      throw new Error("本仓库规则不支持 --rebase 合入；推进 SYNC_COMMIT 用 --merge，其余用 --squash。");
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--require-claude") {
      opts.requireClaude = true;
    } else if (arg === "--skip-auto-claude") {
      opts.skipAutoClaude = true;
    } else if (arg === "--cloud-deepseek-only") {
      opts.cloudDeepseekOnly = true;
    } else if (arg === "--auto-update-behind") {
      opts.autoUpdateBehind = true;
    } else if (arg === "--merge") {
      opts.requestedMethod = "merge";
    } else if (arg === "--squash") {
      opts.requestedMethod = "squash";
    } else if (arg === "--pr" && argv[i + 1]) {
      const n = Number(argv[i + 1]);
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid PR number: ${argv[i + 1]}`);
      opts.prNumber = n;
      i += 1;
    } else if (arg.startsWith("--pr=")) {
      const raw = arg.slice("--pr=".length);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid PR number: ${raw}`);
      opts.prNumber = n;
    } else if (arg === "--claude-receipt" && argv[i + 1]) {
      opts.claudeReceiptPath = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--claude-receipt=")) {
      const val = arg.slice("--claude-receipt=".length).trim();
      if (!val) throw new Error("Invalid value for --claude-receipt");
      opts.claudeReceiptPath = val;
    } else if (!arg.startsWith("-") && opts.prNumber === null) {
      const n = Number(arg);
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid PR number: ${arg}`);
      opts.prNumber = n;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

const MERGE_LOCK_FILENAME = "wxtz-pr-merge.lock";
const MERGE_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function defaultSleepSyncMs(ms) {
  if (ms > 0) Atomics.wait(MERGE_SLEEP_BUF, 0, 0, ms);
}

function defaultExec(cmd, args, cwd, execOpts = {}) {
  const timeoutMs = Number(execOpts?.timeoutMs);
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeout: timeoutMs } : {}),
  }).trim();
}

function parseJsonOrFail(raw, label) {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`${label} 返回非合法 JSON：${String(err)}`);
  }
}

export function syncLocalMainAfterMerge(rootDir, { baseRef, headRef, headSha, execGit } = {}) {
  const runGit = execGit ?? ((args) => defaultExec("git", ["-c", "core.quotepath=false", ...args], rootDir));
  const cleanBase = String(baseRef ?? "").trim();
  const cleanHead = String(headRef ?? "").trim();
  const expectedHeadSha = String(headSha ?? "").trim().toLowerCase();
  if (!cleanBase || !cleanHead || cleanHead === cleanBase) {
    return { synced: false, skippedReason: "no_distinct_head_branch", deletedBranch: null };
  }
  let currentBranch = "";
  try {
    currentBranch = runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
  } catch (err) {
    return { synced: false, skippedReason: `无法读取当前分支：${String(err)}`, deletedBranch: null };
  }
  if (currentBranch !== cleanHead) {
    return { synced: false, skippedReason: `当前工作区位于 ${currentBranch}（非 ${cleanHead}），跳过自动切换`, deletedBranch: null };
  }
  try {
    const dirty = runGit(["status", "--porcelain=v1", "-uall"]);
    if (dirty) {
      return { synced: false, skippedReason: "工作区存在未提交改动，跳过自动切换与删分支", deletedBranch: null };
    }
  } catch (err) {
    return { synced: false, skippedReason: `读取工作区状态失败：${String(err)}`, deletedBranch: null };
  }
  let localHeadSha = "";
  try {
    localHeadSha = runGit(["rev-parse", `refs/heads/${cleanHead}`]).toLowerCase();
  } catch (err) {
    return { synced: false, skippedReason: `无法解析本地分支 ${cleanHead}：${String(err)}`, deletedBranch: null };
  }
  try {
    runGit(["fetch", "--no-tags", "origin", cleanBase]);
    runGit(["merge-base", "--is-ancestor", `refs/heads/${cleanBase}`, `origin/${cleanBase}`]);
  } catch (err) {
    return {
      synced: false,
      skippedReason: `本地 ${cleanBase} 无法快进到 origin/${cleanBase}（可能存在未推送分叉），已保持在 ${cleanHead}：${String(err)}`,
      deletedBranch: null,
    };
  }
  try {
    runGit(["checkout", cleanBase]);
    runGit(["merge", "--ff-only", `origin/${cleanBase}`]);
  } catch (err) {
    return { synced: false, skippedReason: `同步本地 ${cleanBase} 失败：${String(err)}`, deletedBranch: null };
  }

  let deletedBranch = null;
  let deleteNote = null;
  try {
    const wtList = runGit(["worktree", "list", "--porcelain"]);
    const targetRefLine = `branch refs/heads/${cleanHead}`;
    const inOtherWorktree = wtList
      .split(/\r?\n/)
      .some((line) => line.trim() === targetRefLine);
    let isBaseAncestor = false;
    try {
      runGit(["merge-base", "--is-ancestor", localHeadSha, `origin/${cleanBase}`]);
      isBaseAncestor = true;
    } catch {
      isBaseAncestor = false;
    }
    const matchesMergedHead = Boolean(expectedHeadSha && localHeadSha === expectedHeadSha);
    if (inOtherWorktree) {
      deleteNote = `分支 ${cleanHead} 仍绑定在其他 worktree，已保留`;
    } else if (!matchesMergedHead && !isBaseAncestor) {
      deleteNote = `本地分支 ${cleanHead} (${localHeadSha.slice(0, 7)}) 与已合入提交 (${expectedHeadSha.slice(0, 7) || "unknown"}) 不一致且非 origin/${cleanBase} 祖先，已保留防丢未推送提交`;
    } else {
      runGit(["branch", "-D", cleanHead]);
      deletedBranch = cleanHead;
    }
  } catch (err) {
    deleteNote = `删除旧分支 ${cleanHead} 失败：${String(err)}`;
  }
  return { synced: true, baseRef: cleanBase, deletedBranch, ...(deleteNote ? { skippedReason: deleteNote } : {}) };
}

function isDeepseekPendingReason(reason) {
  const text = String(reason ?? "");
  return /仍在运行中|未找到|缺少远端 DeepSeek|与当前 PR HEAD .* 不一致/.test(text);
}

function isCiPendingReason(summary) {
  const text = String(summary ?? "").toLowerCase();
  return /in_progress|queued|pending|运行中|未完成|缺少|尚未/.test(text);
}

function runPrMergeUnlocked(rootDir, opts = {}) {
  const prNumber = Number(opts.prNumber);
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    return { ok: false, stage: "args", summary: `非法 PR 编号：${String(opts.prNumber)}` };
  }

  const ghBin = resolveGhBinary(opts.env ?? process.env);
  const execGh = opts.execGh ?? ((args, execOpts) => defaultExec(ghBin, args, rootDir, execOpts));
  const execGit = opts.execGit ?? ((args) => defaultExec("git", ["-c", "core.quotepath=false", ...args], rootDir));
  const sleepFn = opts.sleepFn ?? defaultSleepSyncMs;
  const pollIntervalMs = Number(opts.pollIntervalMs ?? 3_000);
  const headPollTimeoutMs = Number(opts.headPollTimeoutMs ?? 60_000);
  const reviewPollMs = Number(opts.reviewPollMs ?? 10_000);
  const reviewTimeoutMs = Number(opts.reviewTimeoutMs ?? 180_000);
  const rawChecksWatchTimeoutMs = Number(opts.checksWatchTimeoutMs ?? 15 * 60 * 1_000);
  const checksWatchTimeoutMs = Number.isFinite(rawChecksWatchTimeoutMs) && rawChecksWatchTimeoutMs > 0
    ? rawChecksWatchTimeoutMs
    : 15 * 60 * 1_000;
  const autoUpdateBehind = Boolean(!opts.dryRun && opts.autoUpdateBehind);
  const maxBehindUpdates = autoUpdateBehind ? 2 : 0;

  let ownerRepo = opts.ownerRepo ?? null;
  if (!ownerRepo) {
    try {
      ownerRepo = parseGithubOwnerRepo(execGit(["remote", "get-url", "origin"]));
    } catch (err) {
      return { ok: false, stage: "repo", summary: `无法读取 origin 远端地址：${String(err)}` };
    }
  }
  if (!ownerRepo) {
    return { ok: false, stage: "repo", summary: "无法从 origin 解析 GitHub owner/repo" };
  }

  const waitForChecksFn = opts.waitForChecksFn ?? ((prNum) => {
    try {
      execGh(
        ["pr", "checks", String(prNum), "--watch", "--interval", "15", "--repo", ownerRepo],
        { timeoutMs: checksWatchTimeoutMs },
      );
    } catch {
      // Re-evaluation via check-runs API below reports the authoritative failure reason.
    }
  });

  const performUpdateBranchAndWait = (oldHeadSha) => {
    try {
      execGh([
        "api",
        "-X",
        "PUT",
        `repos/${ownerRepo}/pulls/${prNumber}/update-branch`,
        "-f",
        `expected_head_sha=${oldHeadSha}`,
      ]);
    } catch (err) {
      return { ok: false, summary: `自动 update-branch 失败：${String(err)}` };
    }

    const maxPolls = Math.max(1, Math.ceil(headPollTimeoutMs / Math.max(1, pollIntervalMs)));
    let newHeadSha = "";
    for (let i = 0; i < maxPolls; i += 1) {
      sleepFn(pollIntervalMs);
      try {
        const refreshed = parseJsonOrFail(execGh(["api", `repos/${ownerRepo}/pulls/${prNumber}`]), "PR metadata");
        const candidate = String(refreshed?.head?.sha ?? "").trim();
        if (FULL_SHA_RE.test(candidate) && candidate !== oldHeadSha) {
          newHeadSha = candidate;
          break;
        }
      } catch {
        // Retry poll until timeout
      }
    }
    if (!newHeadSha) {
      return { ok: false, summary: `自动 update-branch 后 ${Math.round(headPollTimeoutMs / 1000)}s 内 PR #${prNumber} HEAD 未推进` };
    }
    sleepFn(Math.min(5_000, pollIntervalMs));
    waitForChecksFn(prNumber, newHeadSha);
    return { ok: true, newHeadSha };
  };

  let didUpdateBranch = false;
  let updatedBranchCount = 0;

  for (let attempt = 0; attempt <= maxBehindUpdates; attempt += 1) {
    let pr;
    try {
      pr = parseJsonOrFail(execGh(["api", `repos/${ownerRepo}/pulls/${prNumber}`]), "PR metadata");
    } catch (err) {
      return { ok: false, stage: "pr-fetch", summary: `读取 PR #${prNumber} 信息失败：${String(err)}` };
    }

    if (pr?.state !== "open") {
      return { ok: false, stage: "pr-state", summary: `PR #${prNumber} 不是 open 状态（实得：${String(pr?.state)}）` };
    }
    if (pr?.draft) {
      return { ok: false, stage: "pr-state", summary: `PR #${prNumber} 仍是 Draft 状态，禁止合并` };
    }
    if (pr?.mergeable === false || pr?.mergeable_state === "dirty") {
      return { ok: false, stage: "pr-state", summary: `PR #${prNumber} 与目标分支存在合并冲突` };
    }

    const headSha = String(pr?.head?.sha ?? "").trim();
    const headRef = String(pr?.head?.ref ?? "").trim();
    const baseSha = String(pr?.base?.sha ?? "").trim();
    const baseRef = String(pr?.base?.ref ?? "main").trim() || "main";
    if (!FULL_SHA_RE.test(headSha) || !FULL_SHA_RE.test(baseSha)) {
      return { ok: false, stage: "pr-state", summary: `PR #${prNumber} 缺少有效的 head/base commit SHA` };
    }

    const templatePath = path.join(rootDir, ".github/PULL_REQUEST_TEMPLATE.md");
    const templateText = fs.existsSync(templatePath) ? fs.readFileSync(templatePath, "utf8") : undefined;
    const metaRes = validatePrMetadata({ title: pr.title ?? "", body: pr.body ?? "", templateText });
    if (!metaRes.ok) {
      return { ok: false, stage: "pr-metadata", summary: metaRes.errors.join("；") };
    }

    if (autoUpdateBehind && pr?.mergeable_state === "behind" && attempt < maxBehindUpdates) {
      const updRes = performUpdateBranchAndWait(headSha);
      if (!updRes.ok) {
        return { ok: false, stage: "auto-update-behind", summary: updRes.summary };
      }
      didUpdateBranch = true;
      updatedBranchCount += 1;
      continue;
    }

    if (!resolveCommitSha(rootDir, headSha) || !resolveCommitSha(rootDir, baseSha)) {
      try {
        execGit(["fetch", "--no-tags", "origin", baseRef, `pull/${prNumber}/head`]);
      } catch (err) {
        return { ok: false, stage: "git-fetch", summary: `拉取 PR #${prNumber} 提交对象失败：${String(err)}` };
      }
    }

    const requiredChecks = opts.requiredChecks ?? loadRequiredCiChecks(rootDir);
    const maxCiPolls = didUpdateBranch ? Math.max(1, Math.ceil(reviewTimeoutMs / Math.max(1, reviewPollMs))) : 1;
    let checkRuns = [];
    let ciRes = null;
    for (let i = 0; i < maxCiPolls; i += 1) {
      try {
        const checkJson = parseJsonOrFail(
          execGh(["api", `repos/${ownerRepo}/commits/${headSha}/check-runs?per_page=100`]),
          "check-runs",
        );
        checkRuns = Array.isArray(checkJson?.check_runs) ? checkJson.check_runs : [];
      } catch (err) {
        return { ok: false, stage: "remote-ci", summary: `读取 PR #${prNumber} check-runs 失败：${String(err)}` };
      }
      ciRes = evaluateRemoteCheckRuns({
        requiredChecks,
        checkRuns,
        commitSha: headSha,
        pushedToOrigin: true,
        allowReason: null,
      });
      if (ciRes.ok || !didUpdateBranch || !isCiPendingReason(ciRes.summary) || i + 1 >= maxCiPolls) {
        break;
      }
      sleepFn(reviewPollMs);
    }
    if (!ciRes.ok || ciRes.bypassed) {
      return { ok: false, stage: "remote-ci", summary: ciRes.summary };
    }

    const requireClaude = Boolean(opts.requireClaude || opts.claudeReceiptPath);
    const remediation = `请先执行 ./scripts/with-node.sh npm run review:ai -- --base origin/${baseRef} --model ${DEFAULT_CLAUDE_REVIEW_MODEL} --no-fallback`;
    const claudeEval = evaluateAiReviewReceiptForCommit(rootDir, {
      headCommit: headSha,
      baseCommit: baseSha,
      receiptPath: opts.claudeReceiptPath ?? null,
    });
    let claudePayload = null;
    let claudeWarnings = 0;
    let reviewPolicy = "deepseek-only";

    if (requireClaude) {
      if (!claudeEval.ok) {
        return {
          ok: false,
          stage: "claude-review",
          summary: `${claudeEval.reason}（${claudeEval.status}）。${remediation}`,
        };
      }
      if (!isGenuineClaudePassReceipt(claudeEval.receipt)) {
        const r = claudeEval.receipt;
        return {
          ok: false,
          stage: "claude-review",
          summary: `本地审查回执未满足 Claude 零 blocker 直合要求（status=${r?.status}, blockers=${r?.blockerCount}, vendor=${r?.reviewerVendor}, model=${r?.reviewerModel}）。${remediation}`,
        };
      }
      claudeWarnings = claudeEval.receipt.warningCount;
      reviewPolicy = "dual-llm";
      claudePayload = {
        status: claudeEval.receipt.status,
        vendor: claudeEval.receipt.reviewerVendor,
        model: claudeEval.receipt.reviewerModel,
        warnings: claudeEval.receipt.warningCount,
        receiptPath: claudeEval.receiptPath,
      };
    } else if (claudeEval.ok) {
      const r = claudeEval.receipt;
      if (r?.status === "block" || (r?.blockerCount ?? 0) > 0) {
        return {
          ok: false,
          stage: "claude-review",
          summary: `检测到当前 HEAD 的本地审查回执报告 blocker（status=${r?.status}, blockers=${r?.blockerCount}, model=${r?.reviewerModel}），拒绝合入。修复后请重跑或清理过期回执。${remediation}`,
        };
      }
      if (isGenuineClaudePassReceipt(r)) {
        claudeWarnings = r.warningCount;
        reviewPolicy = "dual-llm";
        claudePayload = {
          status: r.status,
          vendor: r.reviewerVendor,
          model: r.reviewerModel,
          warnings: r.warningCount,
          receiptPath: claudeEval.receiptPath,
        };
      } else {
        claudePayload = {
          skipped: true,
          reason: "optional_claude_skipped",
        };
      }
    } else {
      claudePayload = {
        skipped: true,
        reason: "optional_claude_skipped",
      };
    }

    const stitchConfigPath = path.join(rootDir, "scripts/stitch-territory.json");
    const stitchActor = fs.existsSync(stitchConfigPath)
      ? classifyPrActorAndBranch({
          authorLogin: String(pr?.user?.login ?? ""),
          headRef,
          config: loadStitchTerritoryConfig(rootDir),
        })
      : { ok: true, isStitch: false };
    const allowArbitration = !stitchActor.isStitch && stitchActor.ok;

    const maxReviewPolls = didUpdateBranch ? Math.max(1, Math.ceil(reviewTimeoutMs / Math.max(1, reviewPollMs))) : 1;
    let deepseekRes = null;
    for (let i = 0; i < maxReviewPolls; i += 1) {
      let comments = [];
      try {
        const rawComments = parseJsonOrFail(
          execGh(["api", "--paginate", "--slurp", `repos/${ownerRepo}/issues/${prNumber}/comments`]),
          "PR comments",
        );
        comments = Array.isArray(rawComments) && Array.isArray(rawComments[0]) ? rawComments.flat() : rawComments;
      } catch (err) {
        return { ok: false, stage: "deepseek-review", summary: `读取 PR #${prNumber} 评论失败：${String(err)}` };
      }
      if (i > 0) {
        try {
          const checkJson = parseJsonOrFail(
            execGh(["api", `repos/${ownerRepo}/commits/${headSha}/check-runs?per_page=100`]),
            "check-runs",
          );
          checkRuns = Array.isArray(checkJson?.check_runs) ? checkJson.check_runs : checkRuns;
        } catch {
          // Retain previous checkRuns snapshot on transient poll failure
        }
      }
      deepseekRes = evaluateDeepseekPrComment({
        comments,
        headSha,
        checkRuns,
        rootDir,
        allowArbitration,
      });
      if (deepseekRes.ok || !didUpdateBranch || !isDeepseekPendingReason(deepseekRes.reason) || i + 1 >= maxReviewPolls) {
        break;
      }
      sleepFn(reviewPollMs);
    }
    if (!deepseekRes.ok) {
      return { ok: false, stage: "deepseek-review", summary: deepseekRes.reason };
    }

    const autoClaudeEnabled =
      !requireClaude &&
      !opts.cloudDeepseekOnly &&
      !opts.skipAutoClaude &&
      (opts.autoClaudeQuota !== undefined ? Boolean(opts.autoClaudeQuota) : !opts.execGh);

    if (autoClaudeEnabled && reviewPolicy !== "dual-llm") {
      const env = opts.env ?? process.env;
      const inCloud = isCloudDevboxEnv(env, { platform: opts.platform, fsExists: opts.fsExists });
      let diffContext;
      try {
        diffContext = collectDiffContext(rootDir, { base: baseSha, head: headSha });
      } catch (err) {
        return {
          ok: false,
          stage: "claude-review",
          summary: `收集 PR #${prNumber} 范围 diff 失败，无法执行本地 Claude 自动复核：${String(err)}`,
        };
      }
      const nonExcludedFiles = diffContext.allChangedFiles.filter((p) => !isExcludedReviewFilePath(p));
      const hasCodeChanges = hasReviewableCodeChanges(nonExcludedFiles);
      const isHighRisk = isHighRiskFilesSummary(diffContext.filesSummary);
      const quota = (opts.quotaProbe ?? probeAgyClaudeQuota)({
        agyBin: opts.agyBin || env.AI_REVIEW_AGY_BIN || "agy",
        env,
      });
      const decision = decideLocalClaudeReview({
        quota,
        isCloudDevbox: inCloud,
        isStitch: Boolean(stitchActor.isStitch),
        hasChanges: diffContext.hasChanges,
        hasCodeChanges,
        isHighRisk,
        env,
      });

      if (
        claudeEval.ok &&
        decision.mode === "high-risk-only" &&
        isGenuineClaudePassReceipt(claudeEval.receipt, { allowHighRiskOnly: true })
      ) {
        claudeWarnings = claudeEval.receipt.warningCount;
        reviewPolicy = "dual-llm";
        claudePayload = {
          status: claudeEval.receipt.status,
          vendor: claudeEval.receipt.reviewerVendor,
          model: claudeEval.receipt.reviewerModel,
          warnings: claudeEval.receipt.warningCount,
          receiptPath: claudeEval.receiptPath,
          quotaTier: decision.tier,
          quotaScope: claudeEval.receipt.quotaScope ?? "full",
        };
      } else if (!decision.shouldRun) {
        claudePayload = {
          skipped: true,
          reason: decision.reason,
          quotaTier: decision.tier,
          weeklyRemaining: quota?.weeklyRemaining ?? null,
          fiveHourRemaining: quota?.fiveHourRemaining ?? null,
        };
      } else if (opts.dryRun) {
        claudePayload = {
          skipped: false,
          pendingAutoRunOnMerge: true,
          quotaTier: decision.tier,
          mode: decision.mode,
          model: decision.model,
          effort: decision.effort,
          weeklyRemaining: quota.weeklyRemaining,
          fiveHourRemaining: quota.fiveHourRemaining,
        };
      } else {
        if (!opts.json) {
          console.error(
            `[pr:merge] CLAUDE — 远端门禁已全绿，按本机额度档位 (${decision.tier}, 5h=${Math.round(quota.fiveHourRemaining * 100)}%, weekly=${Math.round(quota.weeklyRemaining * 100)}%, mode=${decision.mode}) 启动 1 次本地 ${decision.model} 复核...`,
          );
        }
        const runnerFn = opts.autoClaudeRunner ?? defaultAutoClaudeRunner;
        const verdict = runnerFn({
          rootDir,
          diffContext,
          model: decision.model,
          effort: decision.effort,
          highRiskChunksOnly: decision.mode === "high-risk-only",
          agyBin: opts.agyBin || env.AI_REVIEW_AGY_BIN || "agy",
          claudeBin: opts.claudeBin || env.AI_REVIEW_CLAUDE_BIN || "claude",
          env,
        });
        if (verdict?.kind === "reviewed") {
          const quotaScope = decision.mode === "high-risk-only" ? "high-risk-chunks" : undefined;
          let archivedPath = null;
          try {
            const archived = writeArchivedCommitAiReviewReceipt(rootDir, verdict, {
              headCommit: headSha,
              baseRef: `origin/${baseRef}`,
              baseCommit: baseSha,
              quotaScope,
            });
            archivedPath = archived.archivePath;
          } catch {
            archivedPath = null;
          }
          const blockers = Array.isArray(verdict.blockers) ? verdict.blockers : [];
          if (verdict.status === "block" || blockers.length > 0) {
            const blockerLines = blockers
              .slice(0, 5)
              .map((b) => `${b.file}${b.line ? `:${b.line}` : ""} — ${b.title}`)
              .join("；");
            return {
              ok: false,
              stage: "claude-review",
              claude: {
                status: "block",
                blockers: blockers.length,
                model: verdict.meta?.reviewerModel ?? decision.model,
                quotaTier: decision.tier,
              },
              summary: `本地 ${verdict.meta?.reviewerModel ?? decision.model}（tier=${decision.tier}）报告 ${blockers.length} 个 blocker，已拦截合入：${blockerLines || verdict.summary || "详见本地回执"}`,
            };
          }
          claudeWarnings = Array.isArray(verdict.warnings) ? verdict.warnings.length : 0;
          reviewPolicy = "dual-llm";
          claudePayload = {
            status: verdict.status,
            vendor: verdict.meta?.reviewerVendor ?? "anthropic",
            model: verdict.meta?.reviewerModel ?? decision.model,
            warnings: claudeWarnings,
            receiptPath: archivedPath,
            quotaTier: decision.tier,
            quotaScope: quotaScope ?? "full",
          };
        } else if (isThirdPartyQuotaError(verdict)) {
          reviewPolicy = "deepseek-only";
          claudePayload = {
            skipped: true,
            reason: "runtime_quota_exhausted",
            quotaTier: decision.tier,
            weeklyRemaining: quota.weeklyRemaining,
            fiveHourRemaining: quota.fiveHourRemaining,
          };
        } else {
          return {
            ok: false,
            stage: "claude-review",
            summary: `本地 Claude 自动审查执行异常：${verdict?.reason ?? "unknown runner error"}（如属本机 CLI 故障可排查 agy 状态或显式传 --skip-auto-claude）`,
          };
        }
      }
    }

    let formalDiff = "";
    try {
      formalDiff = execGit(["diff", `${baseSha}...${headSha}`, "--", "scripts/formal/"]);
    } catch (err) {
      return { ok: false, stage: "merge-method", summary: `检查 SYNC_COMMIT diff 失败：${String(err)}` };
    }
    const advancesSyncCommit = detectFormalSyncCommitAdvance(formalDiff);
    if (advancesSyncCommit && opts.requestedMethod === "squash") {
      return {
        ok: false,
        stage: "merge-method",
        summary: "推进 TLA+ SYNC_COMMIT 的 PR 禁止 Squash，必须使用 --merge 以保留 git merge-base --is-ancestor 祖先链",
      };
    }
    const mergeMethod = advancesSyncCommit ? "merge" : (opts.requestedMethod ?? "squash");

    const warningTriageHint = buildWarningTriageHint({
      claudeWarnings,
      deepseekWarnings: deepseekRes.warnings,
    });

    const payload = {
      ok: true,
      dryRun: Boolean(opts.dryRun),
      merged: false,
      prNumber,
      ownerRepo,
      headSha,
      baseRef,
      mergeMethod,
      advancesSyncCommit,
      updatedBranchCount,
      reviewPolicy,
      warningTriageHint,
      claude: claudePayload,
      deepseek: deepseekRes,
    };

    if (opts.dryRun) {
      const reviewSummary = reviewPolicy === "dual-llm"
        ? `Claude ${claudePayload.model} ${claudePayload.status.toUpperCase()}、DeepSeek ${deepseekRes.model} ${deepseekRes.status.toUpperCase()}`
        : claudePayload?.pendingAutoRunOnMerge
          ? `DeepSeek ${deepseekRes.model} ${deepseekRes.status.toUpperCase()}，将在正式合入时按 ${claudePayload.quotaTier} 档位自动加跑 1 次本地 ${claudePayload.model}（mode=${claudePayload.mode}）`
          : `DeepSeek ${deepseekRes.model} ${deepseekRes.status.toUpperCase()}（本地 Claude 按需可选）`;
      return {
        ...payload,
        summary: `PR #${prNumber} (${headSha.slice(0, 7)}) 已通过全部直合门禁（Verify ${ciRes.passed.length}/${requiredChecks.length}、${reviewSummary}），将使用 --${mergeMethod} 合入`,
      };
    }

    try {
      execGh(["pr", "merge", String(prNumber), `--${mergeMethod}`, "--match-head-commit", headSha, "--repo", ownerRepo]);
    } catch (err) {
      if (autoUpdateBehind && attempt < maxBehindUpdates) {
        let refetchedBehind = false;
        try {
          const refreshed = parseJsonOrFail(execGh(["api", `repos/${ownerRepo}/pulls/${prNumber}`]), "PR metadata");
          refetchedBehind = refreshed?.mergeable_state === "behind";
        } catch {
          refetchedBehind = false;
        }
        if (refetchedBehind || /out of date|base branch was modified|not up to date/i.test(String(err))) {
          const updRes = performUpdateBranchAndWait(headSha);
          if (!updRes.ok) {
            return { ok: false, stage: "auto-update-behind", summary: updRes.summary };
          }
          didUpdateBranch = true;
          updatedBranchCount += 1;
          continue;
        }
      }
      return { ok: false, stage: "merge-exec", summary: `执行 gh pr merge 失败：${String(err)}` };
    }

    const localSync = syncLocalMainAfterMerge(rootDir, { baseRef, headRef, headSha, execGit });
    const stitchDrain = maybeAdvanceNextBehindStitchPr(rootDir, { ownerRepo, defaultBranch: baseRef, execGh });
    const mergedReviewLabel = reviewPolicy === "dual-llm" ? "双第三方大模型审查" : "远端 DeepSeek 审查（本地 Claude 按需可选）";
    return {
      ...payload,
      merged: true,
      localSync,
      stitchDrain,
      summary: `PR #${prNumber} (${headSha.slice(0, 7)}) 已通过${mergedReviewLabel}与远端 CI，并完成 --${mergeMethod} 合入`,
    };
  }
  return { ok: false, stage: "auto-update-behind", summary: `PR #${prNumber} 多次自动 update-branch 后仍落后于目标分支，已停机` };
}

export function runPrMerge(rootDir, opts = {}) {
  const shouldLock = !opts.dryRun && (opts.lockPath !== undefined || !opts.execGh);
  const lockPath = shouldLock ? (opts.lockPath ?? resolveGitCommonLockPath(rootDir, MERGE_LOCK_FILENAME)) : null;
  try {
    return withCrossWorktreeLock(
      lockPath,
      () => runPrMergeUnlocked(rootDir, opts),
      { label: "pr-merge-lock", ...(opts.lockOpts ?? {}) },
    );
  } catch (err) {
    if (err instanceof CrossWorktreeLockTimeoutError || (err && typeof err === "object" && "code" in err && err.code === "LOCK_TIMEOUT")) {
      return {
        ok: false,
        stage: "merge-lock",
        summary: err instanceof Error ? err.message : String(err),
      };
    }
    throw err;
  }
}

export function maybeAdvanceNextBehindStitchPr(rootDir, { ownerRepo, defaultBranch = "main", execGh }) {
  try {
    const config = loadStitchTerritoryConfig(rootDir);
    const rawOpen = parseJsonOrFail(
      execGh(["api", "--paginate", "--slurp", `repos/${ownerRepo}/pulls?state=open&base=${encodeURIComponent(defaultBranch)}&per_page=100`]),
      "open pulls",
    );
    const openPrs = Array.isArray(rawOpen) && Array.isArray(rawOpen[0]) ? rawOpen.flat() : rawOpen;
    const sameRepoOpen = openPrs.filter(
      (p) =>
        !p?.draft &&
        String(p?.head?.repo?.full_name ?? "").toLowerCase() === ownerRepo.toLowerCase() &&
        p?.head?.repo?.fork !== true,
    );
    const hasPrimaryOpen = sameRepoOpen.some(
      (p) => !classifyPrActorAndBranch({ authorLogin: p?.user?.login, headRef: p?.head?.ref, config }).isStitch,
    );
    if (hasPrimaryOpen) return { advanced: false, reason: "primary-open" };

    const stitchOpen = sameRepoOpen
      .filter((p) => classifyPrActorAndBranch({ authorLogin: p?.user?.login, headRef: p?.head?.ref, config }).mode === "stitch")
      .sort((a, b) => Number(a.number) - Number(b.number));
    for (const item of stitchOpen) {
      const prDetail = parseJsonOrFail(execGh(["api", `repos/${ownerRepo}/pulls/${item.number}`]), "stitch PR detail");
      if (prDetail?.mergeable_state !== "behind") continue;
      const rawFiles = parseJsonOrFail(
        execGh(["api", "--paginate", "--slurp", `repos/${ownerRepo}/pulls/${item.number}/files?per_page=100`]),
        "stitch PR files",
      );
      const files = Array.isArray(rawFiles) && Array.isArray(rawFiles[0]) ? rawFiles.flat() : rawFiles;
      if (!Array.isArray(files) || files.length === 0) continue;
      if (files.some((f) => !isTerritorySAllowedPath(f?.filename, config) || (f?.previous_filename && !isTerritorySAllowedPath(f.previous_filename, config)))) {
        continue;
      }
      const headSha = String(prDetail?.head?.sha ?? "").trim();
      execGh([
        "api",
        "-X",
        "PUT",
        `repos/${ownerRepo}/pulls/${item.number}/update-branch`,
        "-f",
        `expected_head_sha=${headSha}`,
      ]);
      return { advanced: true, prNumber: item.number, headSha };
    }
    return { advanced: false, reason: "no-eligible-behind" };
  } catch (err) {
    return { advanced: false, reason: String(err) };
  }
}

function printHelp() {
  console.log(`Usage: npm run pr:merge -- <pr-number> [options]

Options:
  --dry-run                Validate all gates without merging
  --merge                  Merge with merge commit (forced automatically for SYNC_COMMIT PRs)
  --squash                 Merge with squash commit (default for non-SYNC_COMMIT PRs)
  --auto-update-behind     When behind main, call update-branch, wait for CI + DeepSeek, and retry merge (up to 2x)
  --require-claude         Enforce local genuine Claude v4 receipt (dual-LLM mode)
  --skip-auto-claude       Skip automatic local Claude quota-tiered review on merge
  --claude-receipt <path>  Explicit local Claude v4 receipt path (implies --require-claude)
  --cloud-deepseek-only    Backward-compatible alias for default Verify + remote DeepSeek gate
  --json                   Output JSON result
  -h, --help               Show this help message
`);
}

function main() {
  let opts;
  try {
    opts = parsePrMergeArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[pr:merge] BLOCKED (args) — ${String(err)}`);
    process.exit(2);
  }
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (opts.prNumber === null) {
    printHelp();
    process.exit(2);
  }

  const rootDir = resolveGitToplevel(process.cwd()) ?? process.cwd();
  const res = runPrMerge(rootDir, opts);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.ok) {
    console.log(`[pr:merge] OK${res.dryRun ? " (DRY-RUN)" : ""} — ${res.summary}`);
    if (res.localSync?.synced) {
      const brNote = res.localSync.deletedBranch
        ? `并已删除旧分支 ${res.localSync.deletedBranch}`
        : (res.localSync.skippedReason ?? "旧分支保留");
      console.log(`[pr:merge] SYNC — 已切回并快进 ${res.localSync.baseRef}，${brNote}`);
    } else if (res.localSync?.skippedReason && res.localSync.skippedReason !== "no_distinct_head_branch") {
      console.log(`[pr:merge] SYNC — 已跳过本地收尾（${res.localSync.skippedReason}）`);
    }
    if (res.warningTriageHint) {
      console.log(`[pr:merge] NOTE — ${res.warningTriageHint}`);
    }
  } else {
    console.error(`[pr:merge] BLOCKED (${res.stage}) — ${res.summary}`);
  }
  process.exit(res.ok ? 0 : 1);
}

if (isMainModule(import.meta.url)) {
  main();
}

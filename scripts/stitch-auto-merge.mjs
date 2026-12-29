#!/usr/bin/env node
/**
 * Automated low-risk PR squash-merge gate for GitHub Actions (`stitch-auto-merge.yml`).
 *
 * Reuses `scripts/check-remote-ci.mjs`, `scripts/pr-merge.mjs`, and
 * `scripts/check-pr-metadata.mjs` so auto-merge enforces the exact same Verify +
 * DeepSeek Advisory review bar while blocking CODEOWNERS, archive, ratchet
 * baseline, formal SYNC_COMMIT, and core ledger/money/state-machine changes.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { validatePrMetadata } from "./check-pr-metadata.mjs";
import {
  evaluateRemoteCheckRuns,
  loadRequiredCiChecks,
  parseGithubOwnerRepo,
  resolveGhBinary,
} from "./check-remote-ci.mjs";
import {
  classifyPrActorAndBranch,
  evaluateStitchTerritoryDiff,
  loadStitchTerritoryConfig,
} from "./check-stitch-territory.mjs";
import {
  detectFormalSyncCommitAdvance,
  evaluateDeepseekPrComment,
} from "./pr-merge.mjs";
import { isMainModule, resolveGitToplevel } from "./verify-receipt.mjs";

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const EXPECTED_VERIFY_JOB_COUNT = 3;
const DEFAULT_MERGEABLE_RETRIES = 3;
const DEFAULT_MERGEABLE_WAIT_MS = 2000;
const STALE_CONFLICT_CLOSE_MS = 24 * 3600 * 1000;
const MAX_BEHIND_SYNC_ATTEMPTS = 3;
const STITCH_SYNC_MARKER = "<!-- wxtz-stitch-sync -->";
const STITCH_CONFLICT_MARKER_RE = /<!-- wxtz-stitch-conflict:sha=([0-9a-f]{40}):ts=([^>\s]+) -->/i;

export const PROTECTED_PREFIXES = Object.freeze([
  ".github/workflows/",
  ".githooks/",
  "archive/",
  "scripts/audit/",
  "scripts/lint/",
  "scripts/formal/",
  "formal/",
]);

export const CORE_DOMAIN_PROTECTED_FILES = Object.freeze([
  "packages/shared/src/money.ts",
  "packages/shared/src/status.ts",
  "packages/shared/src/packageInvariants.ts",
  "packages/cloud/src/kit/ledger.ts",
  "packages/cloud/src/kit/orderLifecycle.ts",
  "packages/cloud/src/kit/transition.ts",
  "packages/cloud/src/kit/funnelTransition.ts",
  "packages/cloud/src/kit/txInvariantCage.ts",
  "packages/cloud/src/kit/worldInvariants.ts",
  "packages/cloud/src/kit/stockLock.ts",
  "packages/cloud/src/kit/db.ts",
  "packages/cloud/src/services/supplyAndPayout.ts",
  "packages/cloud/src/services/buyerMall.ts",
]);

export const PROTECTED_EXACT_PATHS = Object.freeze([
  ".github/CODEOWNERS",
  ".github/REVIEW_POLICY.md",
  ".agents/hooks.json",
  ".oxlintrc.json",
  "scripts/audit/ratchet-baseline.json",
  "scripts/stitch-auto-merge.mjs",
  "scripts/pr-merge.mjs",
  "scripts/check-remote-ci.mjs",
  "scripts/check-pr-metadata.mjs",
  "scripts/verify-receipt.mjs",
  "scripts/ci-ai-review.mjs",
  "scripts/ai-review-receipt.mjs",
  ...CORE_DOMAIN_PROTECTED_FILES,
]);

const PROTECTED_EXACT_SET = new Set(PROTECTED_EXACT_PATHS);

export function normalizeRepoPath(rawPath) {
  return String(rawPath ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/\/{2,}/g, "/");
}

export function parseCodeownersPatterns(codeownersText) {
  const patterns = [];
  for (const rawLine of String(codeownersText ?? "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    let pattern = "";
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === "\\" && i + 1 < trimmed.length) {
        pattern += trimmed[i + 1];
        i += 1;
        continue;
      }
      if (/\s/.test(ch)) break;
      pattern += ch;
    }
    if (pattern) patterns.push(pattern);
  }
  return patterns;
}

function globToRegexFragment(globBody) {
  let out = "";
  for (let i = 0; i < globBody.length; i += 1) {
    const ch = globBody[i];
    if (ch === "*") {
      if (globBody[i + 1] === "*") {
        if (globBody[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function compileCodeownersPattern(rawPattern) {
  let pat = String(rawPattern ?? "").trim().replace(/\\/g, "/");
  const leadingSlash = pat.startsWith("/");
  if (leadingSlash) pat = pat.replace(/^\/+/, "");
  const dirOnly = pat.endsWith("/");
  if (dirOnly) pat = pat.replace(/\/+$/, "");
  const anchored = leadingSlash || pat.includes("/");
  const bodyRe = globToRegexFragment(pat);
  const prefix = anchored ? "^" : "(?:^|/)";
  const suffix = dirOnly ? "/.+" : "(?:$|/)";
  return new RegExp(`${prefix}${bodyRe}${suffix}`);
}

export function evaluateProtectedChanges({ rootDir, files, changedFilesCount, codeownersText }) {
  if (!Array.isArray(files) || files.length === 0) {
    return {
      ok: false,
      violations: [],
      summary: "PR 变更文件列表为空，拒绝自动合入",
    };
  }
  if (Number.isInteger(changedFilesCount) && changedFilesCount > files.length) {
    return {
      ok: false,
      violations: [],
      summary: `PR 变更文件数 (${changedFilesCount}) 大于已获取列表 (${files.length})，可能被截断，拒绝自动合入`,
    };
  }

  let rawCodeowners = codeownersText;
  if (rawCodeowners === undefined) {
    const codeownersPath = path.join(rootDir, ".github/CODEOWNERS");
    if (!fs.existsSync(codeownersPath)) {
      return {
        ok: false,
        violations: [],
        summary: "缺少 .github/CODEOWNERS，按 fail-closed 原则拒绝自动合入",
      };
    }
    rawCodeowners = fs.readFileSync(codeownersPath, "utf8");
  }

  const codeownersPatterns = parseCodeownersPatterns(rawCodeowners);
  if (codeownersPatterns.length === 0) {
    return {
      ok: false,
      violations: [],
      summary: ".github/CODEOWNERS 未解析出受保护规则，按 fail-closed 原则拒绝自动合入",
    };
  }
  const compiledCodeowners = codeownersPatterns.map((pattern) => ({
    pattern,
    re: compileCodeownersPattern(pattern),
  }));

  const violations = [];
  const seenKey = new Set();
  const record = (filePath, rule) => {
    const key = `${filePath}\0${rule}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    violations.push({ path: filePath, rule });
  };

  for (const entry of files) {
    const candidatePaths = [entry?.filename, entry?.previous_filename]
      .map((p) => normalizeRepoPath(p))
      .filter(Boolean);

    for (const relPath of candidatePaths) {
      for (const item of compiledCodeowners) {
        if (item.re.test(relPath)) {
          record(relPath, `codeowners:${item.pattern}`);
        }
      }
      if (PROTECTED_EXACT_SET.has(relPath)) {
        record(relPath, "protected-file");
      }
      for (const prefix of PROTECTED_PREFIXES) {
        if (relPath.startsWith(prefix)) {
          record(relPath, `protected-prefix:${prefix}`);
        }
      }
    }

    if (detectFormalSyncCommitAdvance(entry?.patch)) {
      record(candidatePaths[0] ?? "(unknown)", "formal-sync-commit");
    }
  }

  if (violations.length === 0) {
    return { ok: true, violations: [], summary: "未触及任何受保护路径" };
  }

  const sample = violations
    .slice(0, 5)
    .map((v) => `${v.path} (${v.rule})`)
    .join("、");
  const more = violations.length > 5 ? ` 等共 ${violations.length} 处` : "";
  return {
    ok: false,
    violations,
    summary: `触及受保护路径或 SYNC_COMMIT：${sample}${more}`,
  };
}

export function flattenPaginatedArray(raw) {
  if (!Array.isArray(raw)) return [];
  if (raw.length > 0 && Array.isArray(raw[0])) {
    return raw.flat();
  }
  return raw;
}

export function flattenPaginatedCheckRuns(raw) {
  if (Array.isArray(raw)) {
    const out = [];
    for (const page of raw) {
      if (Array.isArray(page?.check_runs)) {
        out.push(...page.check_runs);
      } else if (page && typeof page.name === "string") {
        out.push(page);
      }
    }
    return out;
  }
  return Array.isArray(raw?.check_runs) ? raw.check_runs : [];
}

function defaultExec(cmd, args, cwd, extraEnv = null) {
  return execFileSync(cmd, args, {
    cwd,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function deleteRemoteStitchBranch({ execGh, ownerRepo, headRef, config }) {
  const branch = String(headRef ?? "").trim();
  const prefix = String(config?.stitchBranchPrefix ?? "stitch/");
  const preserved = Array.isArray(config?.preservedStitchBranches) ? config.preservedStitchBranches : [];
  if (!branch || !branch.startsWith(prefix) || preserved.includes(branch)) {
    return { deleted: false, reason: "not-deletable-stitch-branch" };
  }
  try {
    execGh(["api", "-X", "DELETE", `repos/${ownerRepo}/git/refs/heads/${encodeURIComponent(branch)}`]);
    return { deleted: true, branch };
  } catch (err) {
    return { deleted: false, branch, reason: String(err) };
  }
}

function postCommentAndClosePr({ execGh, ownerRepo, prNumber, comment, headRef, config }) {
  try {
    execGh(["api", "-X", "POST", `repos/${ownerRepo}/issues/${prNumber}/comments`, "-f", `body=${comment}`]);
  } catch {
    // Best-effort audit comment before closing out-of-bounds Stitch PR.
  }
  let closed = false;
  try {
    execGh(["api", "-X", "PATCH", `repos/${ownerRepo}/pulls/${prNumber}`, "-f", "state=closed"]);
    closed = true;
  } catch (err) {
    return { closed: false, deletedBranch: false, error: String(err) };
  }
  const delRes = deleteRemoteStitchBranch({ execGh, ownerRepo, headRef, config });
  return { closed, deletedBranch: delRes.deleted, branchError: delRes.deleted ? null : delRes.reason };
}

export function queryOpenPrimaryPrs({
  ownerRepo,
  defaultBranch = "main",
  territoryConfig,
  execGh,
}) {
  try {
    const rawOpen = parseJsonOrFail(
      execGh([
        "api",
        "--paginate",
        "--slurp",
        `repos/${ownerRepo}/pulls?state=open&base=${encodeURIComponent(defaultBranch)}&per_page=100`,
      ]),
      "open pulls for yield guard",
    );
    const openPrimaryPrs = flattenPaginatedArray(rawOpen).filter((p) => {
      if (p?.draft) return false;
      if (String(p?.head?.repo?.full_name ?? "").toLowerCase() !== ownerRepo.toLowerCase()) return false;
      if (p?.head?.repo?.fork === true) return false;
      return !classifyPrActorAndBranch({
        authorLogin: p?.user?.login,
        headRef: p?.head?.ref,
        config: territoryConfig,
      }).isStitch;
    });
    return { ok: true, openPrimaryPrs, reason: null };
  } catch (err) {
    return {
      ok: false,
      openPrimaryPrs: null,
      reason: `查询在途主线 PR 失败（yield-to-primary 按 fail-closed 阻断合入）：${String(err)}`,
    };
  }
}

export function maybeSyncOldestBehindStitchPr({
  ownerRepo,
  behindCandidates = [],
  openPrimaryPrs = [],
  execGh,
  execSyncGh,
  dryRun = false,
}) {
  if (!Array.isArray(openPrimaryPrs)) {
    return { ok: false, synced: false, reason: "yield-to-primary-query-failed" };
  }
  if (!execSyncGh) return { ok: true, synced: false, reason: "no-sync-token" };
  if (openPrimaryPrs.length > 0) {
    return { ok: true, synced: false, reason: "yield-to-primary" };
  }
  if (!Array.isArray(behindCandidates) || behindCandidates.length === 0) {
    return { ok: true, synced: false, reason: "no-behind-candidates" };
  }
  const sorted = [...behindCandidates].sort((a, b) => a.prNumber - b.prNumber);
  for (const cand of sorted) {
    let comments = [];
    try {
      const raw = parseJsonOrFail(
        execGh(["api", "--paginate", "--slurp", `repos/${ownerRepo}/issues/${cand.prNumber}/comments?per_page=100`]),
        "sync PR comments",
      );
      comments = flattenPaginatedArray(raw);
    } catch {
      continue;
    }
    const count = comments.filter((c) => typeof c?.body === "string" && c.body.includes(STITCH_SYNC_MARKER)).length;
    if (count >= MAX_BEHIND_SYNC_ATTEMPTS) continue;
    if (dryRun) {
      return { synced: false, dryRun: true, prNumber: cand.prNumber, attempt: count + 1, reason: "dry-run-sync" };
    }
    try {
      execGh([
        "api",
        "-X",
        "POST",
        `repos/${ownerRepo}/issues/${cand.prNumber}/comments`,
        "-f",
        `body=${STITCH_SYNC_MARKER}\nAuto-syncing behind branch with latest main (attempt ${count + 1}/${MAX_BEHIND_SYNC_ATTEMPTS}).`,
      ]);
      execSyncGh([
        "api",
        "-X",
        "PUT",
        `repos/${ownerRepo}/pulls/${cand.prNumber}/update-branch`,
        "-f",
        `expected_head_sha=${cand.headSha}`,
      ]);
      return { synced: true, prNumber: cand.prNumber, attempt: count + 1, headSha: cand.headSha };
    } catch (err) {
      return { synced: false, prNumber: cand.prNumber, reason: String(err) };
    }
  }
  return { synced: false, reason: "sync-attempts-exhausted" };
}

function parseJsonOrFail(raw, label) {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`${label} 返回非合法 JSON：${String(err)}`);
  }
}

function defaultSleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.trunc(ms));
}

export function resolveCandidatePrNumbers({
  ownerRepo,
  defaultBranch = "main",
  explicitPrNumber = null,
  eventName = "",
  eventPayload = null,
  execGh,
}) {
  if (Number.isInteger(explicitPrNumber) && explicitPrNumber > 0) {
    return { ok: true, prNumbers: [explicitPrNumber], headShaByPr: {}, skipReason: null };
  }

  if (eventName === "workflow_run") {
    const wfRun = eventPayload?.workflow_run;
    if (!wfRun) {
      return { ok: true, prNumbers: [], headShaByPr: {}, skipReason: "workflow_run payload 缺失，跳过" };
    }
    if (wfRun.conclusion !== "success" && wfRun.conclusion !== "failure") {
      return {
        ok: true,
        prNumbers: [],
        headShaByPr: {},
        skipReason: `触发工作流 ${String(wfRun.name ?? "unknown")} 结论为 ${String(wfRun.conclusion)}（非 success/failure），跳过`,
      };
    }
    const isIndirectPrEvent = wfRun.event === "pull_request_target" || wfRun.event === "workflow_run";
    if (wfRun.event !== "pull_request" && !isIndirectPrEvent) {
      return {
        ok: true,
        prNumbers: [],
        headShaByPr: {},
        skipReason: `触发事件为 ${String(wfRun.event)}（非 pull_request/pull_request_target/workflow_run），跳过`,
      };
    }
    const headRepoFull = String(wfRun.head_repository?.full_name ?? "").trim();
    if (!headRepoFull || headRepoFull.toLowerCase() !== ownerRepo.toLowerCase()) {
      return {
        ok: true,
        prNumbers: [],
        headShaByPr: {},
        skipReason: `来自 Fork 仓库 (${headRepoFull || "unknown"})，跳过`,
      };
    }

    const headSha = String(wfRun.head_sha ?? "").trim().toLowerCase();
    const headBranch = String(wfRun.head_branch ?? "").trim();
    const headShaByPr = {};
    const rawEventPrs = Array.isArray(wfRun.pull_requests) ? wfRun.pull_requests : [];
    for (const p of rawEventPrs) {
      const sha = String(p?.head?.sha ?? "").trim().toLowerCase();
      if (Number.isInteger(p?.number) && FULL_SHA_RE.test(sha)) {
        headShaByPr[p.number] = sha;
      }
    }
    const exactShaMatches = rawEventPrs
      .filter((p) => Number.isInteger(p?.number) && String(p?.head?.sha ?? "").toLowerCase() === headSha)
      .map((p) => p.number);
    const fromEvent =
      exactShaMatches.length > 0
        ? exactShaMatches
        : isIndirectPrEvent
          ? rawEventPrs.filter((p) => Number.isInteger(p?.number)).map((p) => p.number)
          : [];

    if (fromEvent.length > 0) {
      return { ok: true, prNumbers: [...new Set(fromEvent)], headShaByPr, skipReason: null };
    }

    if (isIndirectPrEvent && (!headBranch || headBranch === defaultBranch)) {
      const wfName = String(wfRun.name ?? "").trim();
      if (wfName && wfName !== "AI PR Review") {
        return {
          ok: true,
          prNumbers: [],
          headShaByPr: {},
          skipReason: `间接触发工作流 ${wfName} 非 AI PR Review，跳过全量扫描`,
        };
      }
      const baseQuery = `repos/${ownerRepo}/pulls?state=open&base=${encodeURIComponent(defaultBranch)}&per_page=100`;
      const basePulls = flattenPaginatedArray(
        parseJsonOrFail(execGh(["api", "--paginate", "--slurp", baseQuery]), "open pulls by base"),
      );
      const candidates = [];
      for (const p of basePulls) {
        if (
          Number.isInteger(p?.number) &&
          !p?.draft &&
          String(p?.head?.repo?.full_name ?? "").toLowerCase() === ownerRepo.toLowerCase() &&
          p?.head?.repo?.fork !== true
        ) {
          candidates.push(p.number);
          const pSha = String(p?.head?.sha ?? "").trim().toLowerCase();
          if (FULL_SHA_RE.test(pSha)) {
            headShaByPr[p.number] = pSha;
          }
        }
      }
      if (candidates.length === 0) {
        return { ok: true, prNumbers: [], headShaByPr: {}, skipReason: `主仓无指向 ${defaultBranch} 的非 Draft Open PR，跳过` };
      }
      return { ok: true, prNumbers: [...new Set(candidates)], headShaByPr, skipReason: null };
    }

    if (!headBranch) {
      return { ok: true, prNumbers: [], headShaByPr: {}, skipReason: `workflow_run 缺少 head_branch（commit=${headSha.slice(0, 7)}），跳过` };
    }
    const owner = ownerRepo.split("/")[0];
    const query = `repos/${ownerRepo}/pulls?state=open&head=${encodeURIComponent(owner)}:${encodeURIComponent(headBranch)}&per_page=100`;
    const pulls = flattenPaginatedArray(parseJsonOrFail(execGh(["api", "--paginate", "--slurp", query]), "open pulls by head"));
    const matched = [];
    for (const p of pulls) {
      const pSha = String(p?.head?.sha ?? "").trim().toLowerCase();
      if (
        Number.isInteger(p?.number) &&
        (isIndirectPrEvent || pSha === headSha) &&
        String(p?.head?.repo?.full_name ?? "").toLowerCase() === ownerRepo.toLowerCase() &&
        p?.head?.repo?.fork !== true
      ) {
        matched.push(p.number);
        if (FULL_SHA_RE.test(pSha)) {
          headShaByPr[p.number] = pSha;
        }
      }
    }
    if (matched.length === 0) {
      return {
        ok: true,
        prNumbers: [],
        headShaByPr: {},
        skipReason: `未找到匹配提交 ${headSha.slice(0, 7)} 的主仓 Open PR，跳过`,
      };
    }
    return { ok: true, prNumbers: [...new Set(matched)], headShaByPr, skipReason: null };
  }

  const query = `repos/${ownerRepo}/pulls?state=open&base=${encodeURIComponent(defaultBranch)}&per_page=100`;
  const pulls = flattenPaginatedArray(parseJsonOrFail(execGh(["api", "--paginate", "--slurp", query]), "open pulls"));
  const headShaByPr = {};
  const prNumbers = [];
  for (const p of pulls) {
    if (
      Number.isInteger(p?.number) &&
      !p?.draft &&
      String(p?.head?.repo?.full_name ?? "").toLowerCase() === ownerRepo.toLowerCase() &&
      p?.head?.repo?.fork !== true
    ) {
      prNumbers.push(p.number);
      const pSha = String(p?.head?.sha ?? "").trim().toLowerCase();
      if (FULL_SHA_RE.test(pSha)) {
        headShaByPr[p.number] = pSha;
      }
    }
  }
  if (prNumbers.length === 0) {
    return { ok: true, prNumbers: [], headShaByPr: {}, skipReason: `主仓无指向 ${defaultBranch} 的非 Draft Open PR，跳过` };
  }
  return { ok: true, prNumbers: [...new Set(prNumbers)], headShaByPr, skipReason: null };
}

export function evaluateAndMaybeMergePr(rootDir, opts = {}) {
  const prNumber = Number(opts.prNumber);
  const ownerRepo = String(opts.ownerRepo ?? "").trim();
  const defaultBranch = String(opts.defaultBranch ?? "main").trim() || "main";
  const dryRun = Boolean(opts.dryRun);
  const ghBin = resolveGhBinary(opts.env ?? process.env);
  const execGh = opts.execGh ?? ((args) => defaultExec(ghBin, args, rootDir));
  const sleep = opts.sleep ?? defaultSleep;
  const mergeableRetries = opts.mergeableRetries ?? DEFAULT_MERGEABLE_RETRIES;
  const mergeableWaitMs = opts.mergeableWaitMs ?? DEFAULT_MERGEABLE_WAIT_MS;

  const skip = (stage, reason, extra = {}) => ({
    ok: true,
    action: "skip",
    merged: false,
    prNumber,
    ownerRepo,
    stage,
    reason,
    ...extra,
  });

  if (!Number.isInteger(prNumber) || prNumber < 1) {
    return skip("args", `非法 PR 编号：${String(opts.prNumber)}`);
  }
  if (!ownerRepo) {
    return skip("repo", "缺少 GitHub owner/repo");
  }

  let pr;
  try {
    for (let attempt = 0; attempt <= mergeableRetries; attempt += 1) {
      pr = parseJsonOrFail(execGh(["api", `repos/${ownerRepo}/pulls/${prNumber}`]), "PR metadata");
      if (pr?.state !== "open" || pr?.draft) break;
      if (pr?.mergeable !== null && pr?.mergeable_state !== "unknown") break;
      if (attempt < mergeableRetries) sleep(mergeableWaitMs);
    }
  } catch (err) {
    return skip("pr-fetch", `读取 PR #${prNumber} 失败：${String(err)}`);
  }

  if (pr?.state !== "open") {
    return skip("pr-state", `PR #${prNumber} 状态为 ${String(pr?.state)}（非 open）`);
  }
  if (pr?.draft) {
    return skip("pr-state", `PR #${prNumber} 仍是 Draft`);
  }

  const headRepoFull = String(pr?.head?.repo?.full_name ?? "").trim();
  const baseRepoFull = String(pr?.base?.repo?.full_name ?? "").trim();
  if (
    !headRepoFull ||
    headRepoFull.toLowerCase() !== ownerRepo.toLowerCase() ||
    pr?.head?.repo?.fork === true ||
    baseRepoFull.toLowerCase() !== ownerRepo.toLowerCase()
  ) {
    return skip("pr-fork", `PR #${prNumber} 来自 Fork 仓库 (${headRepoFull || "unknown"})`);
  }

  const baseRef = String(pr?.base?.ref ?? "").trim();
  if (baseRef !== defaultBranch) {
    return skip("pr-base", `PR #${prNumber} 目标分支为 ${baseRef || "(empty)"}（仅自动合入指向 ${defaultBranch} 的 PR）`);
  }

  let territoryConfig = opts.territoryConfig;
  if (!territoryConfig) {
    try {
      territoryConfig = loadStitchTerritoryConfig(rootDir);
    } catch (err) {
      return skip("territory-config", `读取 stitch-territory.json 失败：${String(err)}`);
    }
  }
  const authorLogin = String(pr?.user?.login ?? "").trim();
  const headRef = String(pr?.head?.ref ?? "").trim();
  const actorRes = classifyPrActorAndBranch({ authorLogin, headRef, config: territoryConfig });
  if (actorRes.mode === "non-stitch") {
    return skip("not-stitch-pr", `PR #${prNumber} 非 Stitch PR（author=${authorLogin || "(empty)"}, head=${headRef || "(empty)"}），跳过`);
  }
  if (!actorRes.ok) {
    if (!actorRes.isStitch) {
      return skip(
        "stitch-identity",
        `非 Stitch 账号误用 stitch/* 分支，仅阻断自动合入（绝不自动关单或删分支）：${actorRes.reason}`,
        { deletedBranch: false },
      );
    }
    const closeMsg = `Closing PR #${prNumber} automatically under Strict Territory Hard-Wall policy: ${actorRes.reason}.`;
    if (dryRun) {
      return {
        ok: true,
        action: "dry-run-close",
        merged: false,
        prNumber,
        ownerRepo,
        stage: "stitch-identity",
        reason: actorRes.reason,
      };
    }
    const closeRes = postCommentAndClosePr({ execGh, ownerRepo, prNumber, comment: closeMsg, headRef, config: territoryConfig });
    return {
      ok: true,
      action: closeRes.closed ? "closed-violation" : "skip",
      merged: false,
      prNumber,
      ownerRepo,
      stage: "stitch-identity",
      deletedBranch: closeRes.deletedBranch,
      reason: closeRes.closed ? `身份/分支越界已自动关单：${actorRes.reason}` : `关单失败：${closeRes.error}`,
    };
  }

  const headSha = String(pr?.head?.sha ?? "").trim();
  if (!FULL_SHA_RE.test(headSha)) {
    return skip("pr-state", `PR #${prNumber} 缺少有效的 40 位 HEAD SHA`);
  }

  let files = [];
  try {
    const rawFiles = parseJsonOrFail(
      execGh(["api", "--paginate", "--slurp", `repos/${ownerRepo}/pulls/${prNumber}/files?per_page=100`]),
      "PR files",
    );
    files = flattenPaginatedArray(rawFiles);
  } catch (err) {
    return skip("pr-files", `读取 PR #${prNumber} 变更文件失败：${String(err)}`, { headSha });
  }

  const territoryRes = evaluateStitchTerritoryDiff({
    rootDir,
    title: pr.title ?? "",
    authorLogin,
    headRef,
    files,
    changedFilesCount: Number.isInteger(pr?.changed_files) ? pr.changed_files : undefined,
    config: territoryConfig,
  });
  const protectionRes = evaluateProtectedChanges({
    rootDir,
    files,
    changedFilesCount: Number.isInteger(pr?.changed_files) ? pr.changed_files : undefined,
    codeownersText: opts.codeownersText,
  });
  if (!territoryRes.ok || !protectionRes.ok) {
    const stage = !territoryRes.ok ? "territory-violation" : "protected-path";
    const summary = !territoryRes.ok ? territoryRes.summary : protectionRes.summary;
    const comment = [
      `Closing Stitch PR #${prNumber} automatically under Strict Territory Hard-Wall policy (${stage}).`,
      "",
      `- Reason: ${summary}`,
      "- Stitch auto-PRs are restricted to Territory S (`scripts/stitch-territory.json`).",
      "- For cloud/shared/workstation security or entropy ideas, emit a Suggestion/Insight via Loop 2 instead of opening a PR.",
    ].join("\n");
    if (dryRun) {
      return {
        ok: true,
        action: "dry-run-close",
        merged: false,
        prNumber,
        ownerRepo,
        headSha,
        stage,
        violations: !territoryRes.ok ? territoryRes.violations : protectionRes.violations,
        reason: summary,
      };
    }
    const closeRes = postCommentAndClosePr({ execGh, ownerRepo, prNumber, comment, headRef, config: territoryConfig });
    return {
      ok: true,
      action: closeRes.closed ? "closed-violation" : "skip",
      merged: false,
      prNumber,
      ownerRepo,
      headSha,
      stage,
      deletedBranch: closeRes.deletedBranch,
      violations: !territoryRes.ok ? territoryRes.violations : protectionRes.violations,
      reason: closeRes.closed ? `越界已自动关单并清理分支（${summary}）` : `越界关单失败：${closeRes.error}`,
    };
  }

  let openPrimaryPrs = [];
  if (opts.openPrimaryPrs === null || opts.yieldQueryError) {
    return {
      ok: false,
      action: "error",
      merged: false,
      prNumber,
      ownerRepo,
      headSha,
      stage: "yield-to-primary",
      reason: String(opts.yieldQueryError ?? "查询在途主线 PR 失败，按 fail-closed 拒绝自动合入"),
    };
  }
  if (typeof opts.loadOpenPrimaryPrs === "function") {
    const yieldRes = opts.loadOpenPrimaryPrs();
    if (!yieldRes || yieldRes.ok === false || !Array.isArray(yieldRes.openPrimaryPrs)) {
      return {
        ok: false,
        action: "error",
        merged: false,
        prNumber,
        ownerRepo,
        headSha,
        stage: "yield-to-primary",
        reason: String(yieldRes?.reason ?? "查询在途主线 PR 失败，按 fail-closed 拒绝自动合入"),
      };
    }
    openPrimaryPrs = yieldRes.openPrimaryPrs;
  } else if (opts.queryOpenPrimaryPrs === true) {
    const yieldRes = queryOpenPrimaryPrs({ ownerRepo, defaultBranch, territoryConfig, execGh });
    if (!yieldRes.ok) {
      return {
        ok: false,
        action: "error",
        merged: false,
        prNumber,
        ownerRepo,
        headSha,
        stage: "yield-to-primary",
        reason: yieldRes.reason,
      };
    }
    openPrimaryPrs = yieldRes.openPrimaryPrs;
  } else if (Array.isArray(opts.openPrimaryPrs)) {
    openPrimaryPrs = opts.openPrimaryPrs;
  }
  if (openPrimaryPrs.length > 0) {
    return skip(
      "yield-to-primary",
      `主线存在 ${openPrimaryPrs.length} 个在途非 Draft PR（#${openPrimaryPrs.map((p) => p.number).join(", #")}），Stitch 暂停抢占 ${defaultBranch}`,
      { headSha },
    );
  }

  if (pr?.mergeable === false || pr?.mergeable_state === "dirty") {
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    let firstConflictMs = NaN;
    try {
      const rawComments = parseJsonOrFail(
        execGh(["api", "--paginate", "--slurp", `repos/${ownerRepo}/issues/${prNumber}/comments?per_page=100`]),
        "conflict marker comments",
      );
      const prComments = flattenPaginatedArray(rawComments);
      for (const c of prComments) {
        const login = String(c?.user?.login ?? "").toLowerCase();
        if (login !== "github-actions[bot]" && login !== "app/github-actions") continue;
        const m = typeof c?.body === "string" ? STITCH_CONFLICT_MARKER_RE.exec(c.body) : null;
        if (m && m[1].toLowerCase() === headSha.toLowerCase()) {
          const parsed = Date.parse(m[2]);
          if (Number.isFinite(parsed) && (!Number.isFinite(firstConflictMs) || parsed < firstConflictMs)) {
            firstConflictMs = parsed;
          }
        }
      }
    } catch {
      firstConflictMs = NaN;
    }
    if (!Number.isFinite(firstConflictMs)) {
      if (!dryRun) {
        const isoNow = new Date(nowMs).toISOString();
        try {
          execGh([
            "api",
            "-X",
            "POST",
            `repos/${ownerRepo}/issues/${prNumber}/comments`,
            "-f",
            `body=<!-- wxtz-stitch-conflict:sha=${headSha}:ts=${isoNow} -->\nMerge conflict detected against \`${defaultBranch}\`. Will auto-close if still conflicting after 24h.`,
          ]);
        } catch {
          // Best-effort marker comment.
        }
      }
      return skip("pr-conflict", `PR #${prNumber} 与 ${defaultBranch} 存在合并冲突（已记录首次冲突时间）`, { headSha });
    }
    if (nowMs - firstConflictMs >= STALE_CONFLICT_CLOSE_MS) {
      const comment = `Closing stale conflicting Stitch PR #${prNumber} (>24h dirty against ${defaultBranch}) so the next loop run starts cleanly from latest ${defaultBranch}.`;
      if (dryRun) {
        return {
          ok: true,
          action: "dry-run-close",
          merged: false,
          prNumber,
          ownerRepo,
          headSha,
          stage: "pr-conflict",
          reason: `PR #${prNumber} 冲突超 24h，dry-run 将自动关闭`,
        };
      }
      const closeRes = postCommentAndClosePr({ execGh, ownerRepo, prNumber, comment, headRef, config: territoryConfig });
      return {
        ok: true,
        action: closeRes.closed ? "closed-stale-conflict" : "skip",
        merged: false,
        prNumber,
        ownerRepo,
        headSha,
        stage: "pr-conflict",
        deletedBranch: closeRes.deletedBranch,
        reason: closeRes.closed ? `PR #${prNumber} 与 ${defaultBranch} 冲突超 24h，已自动关闭并清理分支` : `冲突关单失败：${closeRes.error}`,
      };
    }
    return skip("pr-conflict", `PR #${prNumber} 与 ${defaultBranch} 存在合并冲突`, { headSha });
  }
  if (pr?.mergeable_state === "behind") {
    return skip("pr-behind", `PR #${prNumber} 分支落后于 ${defaultBranch}，需先同步后再合入`, {
      headSha,
      headRef,
      eligibleForSync: true,
    });
  }
  if (pr?.mergeable !== true) {
    return skip(
      "pr-mergeable",
      `PR #${prNumber} 合并状态未就绪（mergeable=${String(pr?.mergeable)}, state=${String(pr?.mergeable_state)}）`,
    );
  }

  const expectedHeadSha = String(opts.expectedHeadSha ?? "").trim().toLowerCase();
  if (expectedHeadSha && headSha.toLowerCase() !== expectedHeadSha) {
    return skip(
      "stale-event",
      `PR #${prNumber} HEAD 已更新为 ${headSha.slice(0, 7)}（触发事件对应 ${expectedHeadSha.slice(0, 7)}），跳过过期事件`,
      { headSha },
    );
  }

  const templatePath = path.join(rootDir, ".github/PULL_REQUEST_TEMPLATE.md");
  const templateText = fs.existsSync(templatePath) ? fs.readFileSync(templatePath, "utf8") : undefined;
  const metaRes = validatePrMetadata({ title: pr.title ?? "", body: pr.body ?? "", templateText });
  if (!metaRes.ok) {
    return skip("pr-metadata", `PR 元数据校验未通过：${metaRes.errors.join("；")}`, { headSha });
  }

  let requiredChecks;
  try {
    requiredChecks = opts.requiredChecks ?? loadRequiredCiChecks(rootDir);
  } catch (err) {
    return skip("verify-config", `读取 Verify 必填任务失败：${String(err)}`, { headSha });
  }
  if (!Array.isArray(requiredChecks) || requiredChecks.length < EXPECTED_VERIFY_JOB_COUNT) {
    return skip(
      "verify-config",
      `Verify 必填任务数异常（期望至少 ${EXPECTED_VERIFY_JOB_COUNT} 项，实得 ${Array.isArray(requiredChecks) ? requiredChecks.length : 0} 项）`,
      { headSha },
    );
  }

  let checkRuns = [];
  try {
    const rawChecks = parseJsonOrFail(
      execGh(["api", "--paginate", "--slurp", `repos/${ownerRepo}/commits/${headSha}/check-runs?per_page=100`]),
      "check-runs",
    );
    checkRuns = flattenPaginatedCheckRuns(rawChecks);
  } catch (err) {
    return skip("verify-ci", `读取 check-runs 失败：${String(err)}`, { headSha });
  }

  const ciRes = evaluateRemoteCheckRuns({
    requiredChecks,
    checkRuns,
    commitSha: headSha,
    pushedToOrigin: true,
    allowReason: null,
  });
  if (!ciRes.ok || ciRes.bypassed) {
    return skip("verify-ci", ciRes.summary, { headSha });
  }

  let comments = [];
  try {
    const rawComments = parseJsonOrFail(
      execGh(["api", "--paginate", "--slurp", `repos/${ownerRepo}/issues/${prNumber}/comments?per_page=100`]),
      "PR comments",
    );
    comments = flattenPaginatedArray(rawComments);
  } catch (err) {
    return skip("deepseek-review", `读取 PR #${prNumber} 评论失败：${String(err)}`, { headSha });
  }

  const deepseekRes = evaluateDeepseekPrComment({ comments, headSha, checkRuns, allowArbitration: false });
  if (!deepseekRes.ok) {
    return skip("deepseek-review", deepseekRes.reason, { headSha });
  }

  if (dryRun) {
    return {
      ok: true,
      action: "dry-run-merge",
      merged: false,
      prNumber,
      ownerRepo,
      headSha,
      mergeMethod: "squash",
      reason: `PR #${prNumber} (${headSha.slice(0, 7)}) 满足自动合入条件（Verify ${ciRes.passed.length}/${requiredChecks.length}、DeepSeek ${deepseekRes.model} ${deepseekRes.status.toUpperCase()}、无受保护路径），dry-run 未执行合入`,
    };
  }

  const mergeArgs = [
    "pr",
    "merge",
    String(prNumber),
    "--squash",
    "--match-head-commit",
    headSha,
    "--repo",
    ownerRepo,
  ];
  try {
    execGh(mergeArgs);
  } catch (err) {
    return skip("merge-exec", `gh pr merge 未执行成功（已跳过，未强行合入）：${String(err)}`, { headSha });
  }

  const delRes = deleteRemoteStitchBranch({ execGh, ownerRepo, headRef, config: territoryConfig });
  return {
    ok: true,
    action: "merged",
    merged: true,
    prNumber,
    ownerRepo,
    headSha,
    deletedBranch: delRes.deleted,
    mergeMethod: "squash",
    deepseek: deepseekRes,
    reason: `PR #${prNumber} (${headSha.slice(0, 7)}) 已通过 Verify ${ciRes.passed.length}/${requiredChecks.length} 与 DeepSeek ${deepseekRes.model} ${deepseekRes.status.toUpperCase()}，完成 --squash 自动合入${delRes.deleted ? "并清理远端分支" : ""}`,
  };
}

export function parseStitchAutoMergeArgs(argv) {
  const opts = {
    prNumber: null,
    ownerRepo: null,
    defaultBranch: null,
    dryRun: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--admin" || arg.startsWith("--admin=")) {
      throw new Error("严禁使用 --admin 参数。");
    } else if (arg === "--rebase" || arg.startsWith("--rebase=")) {
      throw new Error("严禁使用 --rebase 参数；自动合入仅允许 --squash 附带 --match-head-commit。");
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--json") {
      opts.json = true;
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
    } else if (arg === "--repo" && argv[i + 1]) {
      opts.ownerRepo = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith("--repo=")) {
      opts.ownerRepo = arg.slice("--repo=".length).trim();
    } else if (arg === "--base-branch" && argv[i + 1]) {
      opts.defaultBranch = argv[i + 1].trim() || null;
      i += 1;
    } else if (arg.startsWith("--base-branch=")) {
      opts.defaultBranch = arg.slice("--base-branch=".length).trim() || null;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

function appendStepSummary(lines) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  try {
    fs.appendFileSync(summaryPath, `${lines.join("\n")}\n`, "utf8");
  } catch (err) {
    console.warn(`[stitch-auto-merge] WARN — 无法写入 GITHUB_STEP_SUMMARY：${String(err)}`);
  }
}

function printHelp() {
  console.log(`Usage: node scripts/stitch-auto-merge.mjs [options]

Options:
  --pr <number>          Evaluate a specific PR number
  --repo <owner/repo>    GitHub repository (defaults to GITHUB_REPOSITORY or origin remote)
  --base-branch <name>   Target base branch (default: main)
  --dry-run              Evaluate without merging
  --json                 Output JSON report
  -h, --help             Show this help message
`);
}

function main() {
  let opts;
  try {
    opts = parseStitchAutoMergeArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[stitch-auto-merge] ERROR (args) — ${String(err)}`);
    process.exit(2);
  }
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const rootDir = resolveGitToplevel(process.cwd()) ?? process.cwd();
  const ghBin = resolveGhBinary(process.env);
  const execGh = (args) => defaultExec(ghBin, args, rootDir);

  let ownerRepo = opts.ownerRepo || String(process.env.GITHUB_REPOSITORY ?? "").trim();
  if (!ownerRepo) {
    try {
      const originUrl = defaultExec("git", ["remote", "get-url", "origin"], rootDir);
      ownerRepo = parseGithubOwnerRepo(originUrl) ?? "";
    } catch (err) {
      console.error(`[stitch-auto-merge] SKIP (repo) — 无法解析 owner/repo：${String(err)}`);
      process.exit(0);
    }
  }

  const eventName = String(process.env.GITHUB_EVENT_NAME ?? "").trim();
  let eventPayload = null;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (eventPath && fs.existsSync(eventPath)) {
    try {
      eventPayload = JSON.parse(fs.readFileSync(eventPath, "utf8"));
    } catch (err) {
      console.error(`[stitch-auto-merge] SKIP (event) — 读取 GITHUB_EVENT_PATH 失败：${String(err)}`);
      process.exit(0);
    }
  }

  const defaultBranch =
    opts.defaultBranch ||
    String(eventPayload?.repository?.default_branch ?? "").trim() ||
    "main";

  let candidateRes;
  try {
    candidateRes = resolveCandidatePrNumbers({
      ownerRepo,
      defaultBranch,
      explicitPrNumber: opts.prNumber,
      eventName,
      eventPayload,
      execGh,
    });
  } catch (err) {
    console.log(`[stitch-auto-merge] SKIP (resolve) — 查询候选 PR 失败：${String(err)}`);
    appendStepSummary([`- **SKIP** (resolve): 查询候选 PR 失败：${String(err)}`]);
    process.exit(0);
  }

  if (candidateRes.prNumbers.length === 0) {
    const msg = candidateRes.skipReason ?? "无待处理 PR，跳过";
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, results: [], skipReason: msg }, null, 2));
    } else {
      console.log(`[stitch-auto-merge] SKIP — ${msg}`);
    }
    appendStepSummary([`- **SKIP**: ${msg}`]);
    process.exit(0);
  }

  const resolveExpectedHeadShaForPr = (prNum) => {
    if (eventName !== "workflow_run" || opts.prNumber) return "";
    const wfRun = eventPayload?.workflow_run;
    if (!wfRun) return "";
    if (wfRun.event === "pull_request_target" || wfRun.event === "workflow_run") {
      const matched = (Array.isArray(wfRun.pull_requests) ? wfRun.pull_requests : []).find(
        (p) => Number(p?.number) === Number(prNum) && FULL_SHA_RE.test(String(p?.head?.sha ?? "").trim()),
      );
      if (matched) return String(matched.head.sha).trim();
      const pinned = String(candidateRes.headShaByPr?.[prNum] ?? "").trim();
      if (FULL_SHA_RE.test(pinned)) return pinned;
      const wfBranch = String(wfRun.head_branch ?? "").trim();
      return wfBranch && wfBranch !== defaultBranch ? String(wfRun.head_sha ?? "").trim() : "";
    }
    return String(wfRun.head_sha ?? "").trim();
  };
  let territoryConfig;
  try {
    territoryConfig = loadStitchTerritoryConfig(rootDir);
  } catch (err) {
    const msg = `读取 stitch-territory.json 失败：${String(err)}`;
    console.log(`[stitch-auto-merge] SKIP (territory-config) — ${msg}`);
    appendStepSummary([`- **SKIP** (territory-config): ${msg}`]);
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, results: [], skipReason: msg }, null, 2));
    }
    process.exit(0);
  }
  const syncToken = String(process.env.STITCH_SYNC_TOKEN ?? "").trim();
  const execSyncGh = syncToken ? (args) => defaultExec(ghBin, args, rootDir, { GH_TOKEN: syncToken }) : null;

  const yieldQueryRes = queryOpenPrimaryPrs({
    ownerRepo,
    defaultBranch,
    territoryConfig,
    execGh,
  });
  if (!yieldQueryRes.ok) {
    if (opts.json) {
      console.log(
        JSON.stringify(
          { ok: false, stage: "yield-to-primary", reason: yieldQueryRes.reason, results: [] },
          null,
          2,
        ),
      );
    } else {
      console.error(`[stitch-auto-merge] ERROR (yield-to-primary) — ${yieldQueryRes.reason}`);
    }
    appendStepSummary([`- **ERROR** (yield-to-primary): ${yieldQueryRes.reason}`]);
    process.exit(1);
  }
  const openPrimaryPrs = yieldQueryRes.openPrimaryPrs;

  const results = [];
  const behindCandidates = [];
  const summaryLines = ["### Stitch Auto Merge"];
  for (const prNumber of candidateRes.prNumbers) {
    const res = evaluateAndMaybeMergePr(rootDir, {
      ownerRepo,
      prNumber,
      defaultBranch,
      expectedHeadSha: resolveExpectedHeadShaForPr(prNumber),
      dryRun: opts.dryRun,
      execGh,
      openPrimaryPrs,
      territoryConfig,
    });
    results.push(res);
    if (res.eligibleForSync && res.headSha) {
      behindCandidates.push({ prNumber, headSha: res.headSha, headRef: res.headRef });
    }
    const badge =
      res.action === "merged"
        ? "MERGED"
        : res.action === "closed-violation" || res.action === "closed-stale-conflict"
          ? "CLOSED"
          : res.action === "dry-run-merge" || res.action === "dry-run-close"
            ? "DRY-RUN"
            : "SKIP";
    const stagePart = res.stage ? ` (${res.stage})` : "";
    if (!opts.json) {
      console.log(`[stitch-auto-merge] ${badge} PR #${prNumber}${stagePart} — ${res.reason}`);
    }
    summaryLines.push(`- **${badge}** PR #${prNumber}${stagePart}: ${res.reason}`);
  }

  const syncRes = maybeSyncOldestBehindStitchPr({
    ownerRepo,
    behindCandidates,
    openPrimaryPrs,
    execGh,
    execSyncGh,
    dryRun: opts.dryRun,
  });
  if (syncRes.synced || syncRes.dryRun) {
    const label = syncRes.dryRun ? "DRY-RUN-SYNC" : "SYNC";
    if (!opts.json) {
      console.log(`[stitch-auto-merge] ${label} PR #${syncRes.prNumber} — attempt ${syncRes.attempt}/${MAX_BEHIND_SYNC_ATTEMPTS}`);
    }
    summaryLines.push(`- **${label}** PR #${syncRes.prNumber}: attempt ${syncRes.attempt}/${MAX_BEHIND_SYNC_ATTEMPTS}`);
  }

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, results, sync: syncRes }, null, 2));
  }
  appendStepSummary(summaryLines);
  process.exit(0);
}

if (isMainModule(import.meta.url)) {
  main();
}

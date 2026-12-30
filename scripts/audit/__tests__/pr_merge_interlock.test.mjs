import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const RECEIPT_SCRIPT = path.join(ROOT, "scripts/ai-review-receipt.mjs");
const PR_MERGE_SCRIPT = path.join(ROOT, "scripts/pr-merge.mjs");

const receiptMod = await import(pathToFileURL(RECEIPT_SCRIPT).href);
const prMergeMod = await import(pathToFileURL(PR_MERGE_SCRIPT).href);

const {
  evaluateAiReviewReceiptForCommit,
  getAiReviewReceiptPath,
  getArchivedAiReviewReceiptPath,
  isGenuineClaudePassReceipt,
  resolveGitCommonDir,
  writeAiReviewReceipt,
} = receiptMod;

const {
  DEEPSEEK_CHECK_RUN_NAME,
  buildWarningTriageHint,
  detectFormalSyncCommitAdvance,
  evaluateDeepseekPrComment,
  isCloudDevboxEnv,
  parsePrMergeArgs,
  runPrMerge,
  syncLocalMainAfterMerge,
} = prMergeMod;

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pr-merge-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Merge Gate Test"]);
  runGit(dir, ["config", "user.email", "merge-gate@example.com"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), ".local-dev/\n", "utf8");
  fs.mkdirSync(path.join(dir, ".github"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".github/PULL_REQUEST_TEMPLATE.md"),
    fs.readFileSync(path.join(ROOT, ".github/PULL_REQUEST_TEMPLATE.md"), "utf8"),
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "--no-gpg-sign", "-m", "base0"]);
  const base0 = runGit(dir, ["rev-parse", "HEAD"]);

  fs.writeFileSync(path.join(dir, "other.txt"), "other\n", "utf8");
  runGit(dir, ["add", "other.txt"]);
  runGit(dir, ["commit", "--no-gpg-sign", "-m", "base1"]);
  const base1 = runGit(dir, ["rev-parse", "HEAD"]);

  runGit(dir, ["checkout", "-b", "feat/sample"]);
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
  runGit(dir, ["add", "app.ts"]);
  runGit(dir, ["commit", "--no-gpg-sign", "-m", "feat: add app"]);
  const featSha = runGit(dir, ["rev-parse", "HEAD"]);
  const featTree = runGit(dir, ["rev-parse", `${featSha}^{tree}`]);
  return { dir, base0, base1, featSha, featTree };
}

function makeValidPrBody() {
  return [
    "## Why",
    "Add dual LLM merge gate.",
    "- Related issue: N/A",
    "",
    "## What changed",
    "- Added `scripts/pr-merge.mjs`.",
    "",
    "## Scope",
    "- Scripts and docs only.",
    "",
    "## Blast Radius",
    "- Risk level & affected callers/contracts/schemas: low",
    "- Rollback: `git revert <sha>`",
    "",
    "## Verification",
    "- [x] `./scripts/with-node.sh npm run verify` (all 12 gates green)",
    "- [x] Evidence / logs: unit tests green.",
  ].join("\n");
}

function makeDeepseekComment(headSha, overrides = {}) {
  const verdict = overrides.verdict ?? "PASS";
  const model = overrides.model ?? "deepseek-reasoner";
  const chunks = overrides.chunks ?? "2/2";
  const truncatedBytes = overrides.truncatedBytes ?? 0;
  const blockers = overrides.blockers ?? 0;
  const warnings = overrides.warnings ?? (verdict === "WARN" ? 1 : 0);
  const downgraded = overrides.downgraded ?? 0;
  const commit = overrides.commit ?? headSha.slice(0, 7);
  const extra = overrides.extra ?? "";
  return {
    id: overrides.id ?? 101,
    user: overrides.user ?? { login: "github-actions[bot]", type: "Bot" },
    body: [
      "<!-- wxtz-ci-ai-review -->",
      `### AI PR Review — ${verdict}`,
      "",
      `- model=\`${model}\` | chunks=${chunks} | truncatedBytes=${truncatedBytes} | blockers=${blockers} | warnings=${warnings} | downgraded=${downgraded} | commit=\`${commit}\``,
      extra,
    ]
      .filter((line) => line !== undefined)
      .join("\n"),
  };
}

function makeGreenCheckRuns(requiredChecks, overrides = {}) {
  const runs = requiredChecks.map((name, idx) => ({
    id: idx + 1,
    name,
    status: "completed",
    conclusion: "success",
  }));
  runs.push({
    id: 99,
    name: DEEPSEEK_CHECK_RUN_NAME,
    status: overrides.deepseekStatus ?? "completed",
    conclusion: overrides.deepseekConclusion ?? "success",
  });
  return runs;
}

test("isGenuineClaudePassReceipt accepts only non-degraded anthropic Claude pass/warn receipts", () => {
  const base = {
    status: "pass",
    blockerCount: 0,
    warningCount: 0,
    truncatedBytes: 0,
    reviewerVendor: "anthropic",
    reviewerModel: "claude-opus-5-5",
  };
  assert.equal(isGenuineClaudePassReceipt(base), true);
  assert.equal(
    isGenuineClaudePassReceipt({ ...base, status: "warn", warningCount: 2, reviewerModel: "claude-opus-5-5-high" }),
    true,
  );
  assert.equal(
    isGenuineClaudePassReceipt({ ...base, reviewerModel: "claude-sonnet-5-5" }),
    true,
  );
  assert.equal(
    isGenuineClaudePassReceipt({ ...base, reviewerModel: "claude-opus-5-5+claude-sonnet-5-5" }),
    true,
  );

  assert.equal(isGenuineClaudePassReceipt(null), false);
  assert.equal(isGenuineClaudePassReceipt({ ...base, status: "block", blockerCount: 1 }), false);
  assert.equal(isGenuineClaudePassReceipt({ ...base, blockerCount: 1 }), false);
  assert.equal(isGenuineClaudePassReceipt({ ...base, truncatedBytes: 10 }), false);
  assert.equal(isGenuineClaudePassReceipt({ ...base, reviewerModel: "default" }), false);
  assert.equal(isGenuineClaudePassReceipt({ ...base, reviewerModel: "default+claude-opus-5-5" }), false);
  assert.equal(isGenuineClaudePassReceipt({ ...base, reviewerVendor: "google" }), false);
  assert.equal(isGenuineClaudePassReceipt({ ...base, reviewerVendor: "anthropic+google" }), false);
  assert.equal(
    isGenuineClaudePassReceipt({
      ...base,
      reviewerVendor: "anthropic+google",
      reviewerModel: "claude-opus-5-5+default",
    }),
    false,
  );
});

test("writeAiReviewReceipt archives receipts under git common dir and evaluates across branch switch", () => {
  const { dir, base0, base1, featSha, featTree } = initTempRepo();
  try {
    writeAiReviewReceipt(
      dir,
      { status: "pass", blockerCount: 0, warningCount: 0 },
      {
        baseRef: base1,
        authorVendor: "google",
        reviewerVendor: "anthropic",
        reviewerModel: "claude-opus-5-5",
        effort: "medium",
      },
    );

    const commonDir = resolveGitCommonDir(dir);
    assert.ok(commonDir, "expected git common dir");
    const archivedPath = getArchivedAiReviewReceiptPath(dir, featTree);
    assert.ok(archivedPath && fs.existsSync(archivedPath), "expected archived receipt under git common dir");
    assert.equal(archivedPath, path.join(commonDir, "wxtz-ai-review-receipts", `${featTree}.json`));

    fs.rmSync(getAiReviewReceiptPath(dir));
    runGit(dir, ["checkout", "main"]);

    const okRes = evaluateAiReviewReceiptForCommit(dir, { headCommit: featSha, baseCommit: base1 });
    assert.equal(okRes.ok, true, JSON.stringify(okRes));
    assert.equal(okRes.status, "pass");
    assert.equal(okRes.receiptPath, archivedPath);

    const widenedRes = evaluateAiReviewReceiptForCommit(dir, { headCommit: featSha, baseCommit: base0 });
    assert.equal(widenedRes.ok, false);
    assert.equal(widenedRes.status, "stale");

    const parsed = JSON.parse(fs.readFileSync(archivedPath, "utf8"));
    fs.writeFileSync(archivedPath, JSON.stringify({ ...parsed, reviewerVendor: "openai" }), "utf8");
    const tamperedRes = evaluateAiReviewReceiptForCommit(dir, { headCommit: featSha, baseCommit: base1 });
    assert.equal(tamperedRes.ok, false);
    assert.equal(tamperedRes.status, "stale");

    fs.writeFileSync(archivedPath, JSON.stringify(parsed), "utf8");
    const mismatchRes = evaluateAiReviewReceiptForCommit(dir, { headCommit: base1, baseCommit: base0 });
    assert.equal(mismatchRes.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("evaluateDeepseekPrComment accepts only fresh bot DeepSeek PASS/WARN comments with 0 blockers", () => {
  const headSha = "abcdef1234567890abcdef1234567890abcdef12";
  const greenChecks = makeGreenCheckRuns([]);

  const passRes = evaluateDeepseekPrComment({
    comments: [makeDeepseekComment(headSha, { verdict: "PASS", warnings: 0 })],
    headSha,
    checkRuns: greenChecks,
  });
  assert.equal(passRes.ok, true, JSON.stringify(passRes));
  assert.equal(passRes.status, "pass");

  const warnRes = evaluateDeepseekPrComment({
    comments: [makeDeepseekComment(headSha, { verdict: "WARN", warnings: 2 })],
    headSha,
    checkRuns: greenChecks,
  });
  assert.equal(warnRes.ok, true, JSON.stringify(warnRes));
  assert.equal(warnRes.status, "warn");

  const fallbackDsRes = evaluateDeepseekPrComment({
    comments: [makeDeepseekComment(headSha, { model: "deepseek-reasoner+deepseek-chat" })],
    headSha,
    checkRuns: greenChecks,
  });
  assert.equal(fallbackDsRes.ok, true, JSON.stringify(fallbackDsRes));

  const mixedNonDsRes = evaluateDeepseekPrComment({
    comments: [makeDeepseekComment(headSha, { model: "deepseek-reasoner+gpt-4o" })],
    headSha,
    checkRuns: greenChecks,
  });
  assert.equal(mixedNonDsRes.ok, false);

  const spoofed = evaluateDeepseekPrComment({
    comments: [makeDeepseekComment(headSha, { user: { login: "ookiisparrow", type: "User" } })],
    headSha,
    checkRuns: greenChecks,
  });
  assert.equal(spoofed.ok, false);

  const missingCheck = evaluateDeepseekPrComment({
    comments: [makeDeepseekComment(headSha)],
    headSha,
    checkRuns: [],
  });
  assert.equal(missingCheck.ok, false);

  const pendingCheck = evaluateDeepseekPrComment({
    comments: [makeDeepseekComment(headSha)],
    headSha,
    checkRuns: makeGreenCheckRuns([], { deepseekStatus: "in_progress", deepseekConclusion: null }),
  });
  assert.equal(pendingCheck.ok, false);

  const failedCheck = evaluateDeepseekPrComment({
    comments: [makeDeepseekComment(headSha)],
    headSha,
    checkRuns: makeGreenCheckRuns([], { deepseekStatus: "completed", deepseekConclusion: "failure" }),
  });
  assert.equal(failedCheck.ok, false);

  const rejectedVariants = [
    makeDeepseekComment(headSha, { verdict: "BLOCK", blockers: 1, warnings: 0 }),
    makeDeepseekComment(headSha, { verdict: "ERROR" }),
    makeDeepseekComment(headSha, { verdict: "SKIPPED" }),
    makeDeepseekComment(headSha, { model: "gpt-4o" }),
    makeDeepseekComment(headSha, { chunks: "1/2" }),
    makeDeepseekComment(headSha, {
      extra: "\n> Note: 1 chunk(s) exceeded `--max-chunks` cap and were not reviewed automatically.",
    }),
    makeDeepseekComment(headSha, { truncatedBytes: 120 }),
    makeDeepseekComment(headSha, { blockers: 1 }),
    makeDeepseekComment(headSha, { commit: "deadbee" }),
  ];
  for (const comment of rejectedVariants) {
    const res = evaluateDeepseekPrComment({ comments: [comment], headSha, checkRuns: greenChecks });
    assert.equal(res.ok, false, `expected reject for comment:\n${comment.body}`);
  }
});

test("detectFormalSyncCommitAdvance identifies SYNC_COMMIT additions/bumps only and ignores pure deletions", () => {
  const bumpDiff = [
    "diff --git a/scripts/formal/check-dispatch-reship.mjs b/scripts/formal/check-dispatch-reship.mjs",
    "@@ -1,3 +1,3 @@",
    '-export const SYNC_COMMIT = "1111111";',
    '+export const SYNC_COMMIT = "2222222";',
  ].join("\n");
  const retireOnlyDiff = [
    "diff --git a/scripts/formal/check-dispatch-reship.mjs b/scripts/formal/check-dispatch-reship.mjs",
    "@@ -1,3 +1,2 @@",
    '-export const SYNC_COMMIT = "7d6be97";',
  ].join("\n");
  const blankLineAboveContextDiff = [
    "diff --git a/scripts/formal/check-demo.mjs b/scripts/formal/check-demo.mjs",
    "@@ -1,2 +1,3 @@",
    "+",
    ' export const SYNC_COMMIT = "7d6be97";',
  ].join("\n");
  const fileHeaderDiff = [
    "diff --git a/export const SYNC_COMMIT = 1 b/export const SYNC_COMMIT = 1",
    "--- a/export const SYNC_COMMIT = 1",
    "+++ b/export const SYNC_COMMIT = 1",
  ].join("\n");
  const pureDeleteDiff = [
    "diff --git a/scripts/formal/check-dispatch-reship.mjs b/scripts/formal/check-dispatch-reship.mjs",
    "@@ -1,3 +1,2 @@",
    '-export const SYNC_COMMIT = "1111111";',
    "+export const MODEL_SLUG = 'dispatch-reship';",
  ].join("\n");
  assert.equal(detectFormalSyncCommitAdvance(bumpDiff), true);
  assert.equal(detectFormalSyncCommitAdvance(retireOnlyDiff), false);
  assert.equal(detectFormalSyncCommitAdvance(pureDeleteDiff), false);
  assert.equal(detectFormalSyncCommitAdvance(blankLineAboveContextDiff), false);
  assert.equal(detectFormalSyncCommitAdvance(fileHeaderDiff), false);
  assert.equal(detectFormalSyncCommitAdvance("diff --git a/scripts/a.mjs b/scripts/a.mjs\n+export const X = 1;\n"), false);
});

test("parsePrMergeArgs rejects --admin and --rebase", () => {
  assert.deepEqual(parsePrMergeArgs(["42", "--dry-run"]).prNumber, 42);
  assert.equal(parsePrMergeArgs(["42", "--dry-run"]).dryRun, true);
  assert.throws(() => parsePrMergeArgs(["42", "--admin"]), /--admin/);
  assert.throws(() => parsePrMergeArgs(["42", "--rebase"]), /--rebase/);
});

test("runPrMerge enforces all gates, dry-run, SYNC_COMMIT merge strategy, and atomic --match-head-commit", () => {
  const { dir, base1, featSha } = initTempRepo();
  const requiredChecks = ["check-a", "check-b"];
  try {
    writeAiReviewReceipt(
      dir,
      { status: "pass", blockerCount: 0, warningCount: 0 },
      {
        baseRef: base1,
        authorVendor: "google",
        reviewerVendor: "anthropic",
        reviewerModel: "claude-opus-5-5",
        effort: "medium",
      },
    );

    const makeMockGh = (overrides = {}) => {
      const calls = [];
      const execGh = (args) => {
        calls.push(args);
        if (args[0] === "api" && args[1] === "repos/ookiisparrow/wuxiantianzhen/pulls/42") {
          return JSON.stringify({
            number: 42,
            state: overrides.state ?? "open",
            draft: overrides.draft ?? false,
            mergeable: overrides.mergeable ?? true,
            mergeable_state: overrides.mergeableState ?? "clean",
            title: overrides.title ?? "feat(ci): add merge interlock",
            body: overrides.body ?? makeValidPrBody(),
            head: { sha: featSha },
            base: { sha: base1, ref: "main" },
          });
        }
        if (args[0] === "api" && String(args[1]).includes("/check-runs")) {
          return JSON.stringify({
            check_runs: overrides.checkRuns ?? makeGreenCheckRuns(requiredChecks),
          });
        }
        if (args[0] === "api" && args[1] === "--paginate") {
          return JSON.stringify([overrides.comments ?? [makeDeepseekComment(featSha)]]);
        }
        if (args[0] === "pr" && args[1] === "merge") {
          return "Merged PR #42";
        }
        throw new Error(`Unexpected gh call: ${args.join(" ")}`);
      };
      return { calls, execGh };
    };

    const dryMock = makeMockGh();
    const dryRes = runPrMerge(dir, {
      prNumber: 42,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      dryRun: true,
      execGh: dryMock.execGh,
    });
    assert.equal(dryRes.ok, true, JSON.stringify(dryRes));
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.mergeMethod, "squash");
    assert.equal(dryMock.calls.some((c) => c[0] === "pr" && c[1] === "merge"), false);

    const liveMock = makeMockGh();
    const liveRes = runPrMerge(dir, {
      prNumber: 42,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      dryRun: false,
      execGh: liveMock.execGh,
    });
    assert.equal(liveRes.ok, true, JSON.stringify(liveRes));
    const mergeCall = liveMock.calls.find((c) => c[0] === "pr" && c[1] === "merge");
    assert.deepEqual(mergeCall, [
      "pr",
      "merge",
      "42",
      "--squash",
      "--match-head-commit",
      featSha,
      "--repo",
      "ookiisparrow/wuxiantianzhen",
    ]);

    const blockedDraft = runPrMerge(dir, {
      prNumber: 42,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      execGh: makeMockGh({ draft: true }).execGh,
    });
    assert.equal(blockedDraft.ok, false);
    assert.equal(blockedDraft.stage, "pr-state");

    const blockedMeta = runPrMerge(dir, {
      prNumber: 42,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      execGh: makeMockGh({ title: "bad title" }).execGh,
    });
    assert.equal(blockedMeta.ok, false);
    assert.equal(blockedMeta.stage, "pr-metadata");

    const blockedCi = runPrMerge(dir, {
      prNumber: 42,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      execGh: makeMockGh({ checkRuns: [{ id: 1, name: "check-a", status: "in_progress", conclusion: null }] }).execGh,
    });
    assert.equal(blockedCi.ok, false);
    assert.equal(blockedCi.stage, "remote-ci");

    const blockedDeepseek = runPrMerge(dir, {
      prNumber: 42,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      execGh: makeMockGh({ comments: [makeDeepseekComment(featSha, { verdict: "BLOCK", blockers: 1 })] }).execGh,
    });
    assert.equal(blockedDeepseek.ok, false);
    assert.equal(blockedDeepseek.stage, "deepseek-review");

    fs.mkdirSync(path.join(dir, "scripts/formal"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "scripts/formal/check-demo.mjs"),
      'export const SYNC_COMMIT = "1234567";\n',
      "utf8",
    );
    runGit(dir, ["add", "scripts/formal/check-demo.mjs"]);
    runGit(dir, ["commit", "--no-gpg-sign", "-m", "chore(formal): bump sync commit"]);
    const syncHead = runGit(dir, ["rev-parse", "HEAD"]);
    writeAiReviewReceipt(
      dir,
      { status: "pass", blockerCount: 0, warningCount: 0 },
      {
        baseRef: base1,
        authorVendor: "google",
        reviewerVendor: "anthropic",
        reviewerModel: "claude-opus-5-5",
        effort: "medium",
      },
    );

    const syncMock = makeMockGh({
      comments: [makeDeepseekComment(syncHead)],
    });
    const execSyncGh = (args) => {
      if (args[0] === "api" && args[1] === "repos/ookiisparrow/wuxiantianzhen/pulls/42") {
        return JSON.stringify({
          number: 42,
          state: "open",
          draft: false,
          mergeable: true,
          mergeable_state: "clean",
          title: "feat(formal): bump sync commit",
          body: makeValidPrBody(),
          head: { sha: syncHead },
          base: { sha: base1, ref: "main" },
        });
      }
      return syncMock.execGh(args);
    };

    const rejectSquash = runPrMerge(dir, {
      prNumber: 42,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      requestedMethod: "squash",
      execGh: execSyncGh,
    });
    assert.equal(rejectSquash.ok, false);
    assert.equal(rejectSquash.stage, "merge-method");

    const allowMerge = runPrMerge(dir, {
      prNumber: 42,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      execGh: execSyncGh,
    });
    assert.equal(allowMerge.ok, true, JSON.stringify(allowMerge));
    assert.equal(allowMerge.mergeMethod, "merge");
    assert.equal(allowMerge.advancesSyncCommit, true);
    const syncMergeCall = syncMock.calls.find((c) => c[0] === "pr" && c[1] === "merge");
    assert.deepEqual(syncMergeCall, [
      "pr",
      "merge",
      "42",
      "--merge",
      "--match-head-commit",
      syncHead,
      "--repo",
      "ookiisparrow/wuxiantianzhen",
    ]);

    const degradedReceipt = runPrMerge(dir, {
      prNumber: 42,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      execGh: execSyncGh,
      claudeReceiptPath: getAiReviewReceiptPath(dir),
    });
    assert.equal(degradedReceipt.ok, true);

    writeAiReviewReceipt(
      dir,
      { status: "warn", blockerCount: 0, warningCount: 1 },
      {
        baseRef: base1,
        authorVendor: "google",
        reviewerVendor: "anthropic+google",
        reviewerModel: "claude-opus-5-5+default",
        effort: "medium",
      },
    );
    const blockedClaudeFallback = runPrMerge(dir, {
      prNumber: 42,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      requireClaude: true,
      execGh: execSyncGh,
    });
    assert.equal(blockedClaudeFallback.ok, false);
    assert.equal(blockedClaudeFallback.stage, "claude-review");
    assert.match(blockedClaudeFallback.summary, /--model claude-sonnet-5-5/);

    // Optional mode ignores non-blocking degraded fallback receipt and keeps DeepSeek gate active.
    const optionalDegraded = runPrMerge(dir, {
      prNumber: 42,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      dryRun: true,
      execGh: execSyncGh,
    });
    assert.equal(optionalDegraded.ok, true);
    assert.equal(optionalDegraded.reviewPolicy, "deepseek-only");
    assert.equal(optionalDegraded.claude?.skipped, true);

    // Optional mode STILL blocks when a fresh local receipt explicitly reports block.
    writeAiReviewReceipt(
      dir,
      { status: "block", blockerCount: 1, warningCount: 0 },
      {
        baseRef: base1,
        authorVendor: "google",
        reviewerVendor: "anthropic",
        reviewerModel: "claude-sonnet-5-5",
        effort: "medium",
      },
    );
    const blockedLocalBlocker = runPrMerge(dir, {
      prNumber: 42,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      dryRun: true,
      execGh: execSyncGh,
    });
    assert.equal(blockedLocalBlocker.ok, false);
    assert.equal(blockedLocalBlocker.stage, "claude-review");
    assert.match(blockedLocalBlocker.summary, /blocker/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildWarningTriageHint and runPrMerge surface non-blocking warning reminder without blocking merge", () => {
  assert.equal(buildWarningTriageHint({ claudeWarnings: 0, deepseekWarnings: 0 }), null);
  const bothHint = buildWarningTriageHint({ claudeWarnings: 1, deepseekWarnings: 2 });
  assert.match(bothHint ?? "", /Claude=1.*DeepSeek=2/);
  assert.match(bothHint ?? "", /GitHub Issue/);

  const { dir, base1, featSha } = initTempRepo();
  const requiredChecks = ["check-a"];
  try {
    const makeMockGh = (comments) => (args) => {
      if (args[0] === "api" && args[1] === "repos/ookiisparrow/wuxiantianzhen/pulls/45") {
        return JSON.stringify({
          number: 45,
          state: "open",
          draft: false,
          mergeable: true,
          mergeable_state: "clean",
          title: "chore(ci): add non-blocking warning hint",
          body: makeValidPrBody(),
          head: { sha: featSha },
          base: { sha: base1, ref: "main" },
        });
      }
      if (args[0] === "api" && String(args[1]).includes("/check-runs")) {
        return JSON.stringify({ check_runs: makeGreenCheckRuns(requiredChecks) });
      }
      if (args[0] === "api" && args[1] === "--paginate") {
        return JSON.stringify([comments]);
      }
      if (args[0] === "pr" && args[1] === "merge") {
        return "Merged PR #45";
      }
      throw new Error(`Unexpected gh call: ${args.join(" ")}`);
    };

    writeAiReviewReceipt(
      dir,
      { status: "warn", blockerCount: 0, warningCount: 1 },
      {
        baseRef: base1,
        authorVendor: "google",
        reviewerVendor: "anthropic",
        reviewerModel: "claude-opus-5-5",
        effort: "medium",
      },
    );
    const warnGh = makeMockGh([makeDeepseekComment(featSha, { verdict: "WARN", warnings: 2 })]);

    const dryWarn = runPrMerge(dir, {
      prNumber: 45,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      dryRun: true,
      requiredChecks,
      execGh: warnGh,
    });
    assert.equal(dryWarn.ok, true, JSON.stringify(dryWarn));
    assert.match(dryWarn.warningTriageHint ?? "", /Claude=1.*DeepSeek=2/);

    const mergedWarn = runPrMerge(dir, {
      prNumber: 45,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      execGh: warnGh,
    });
    assert.equal(mergedWarn.ok, true, JSON.stringify(mergedWarn));
    assert.equal(mergedWarn.merged, true);
    assert.match(mergedWarn.warningTriageHint ?? "", /Claude=1.*DeepSeek=2/);

    writeAiReviewReceipt(
      dir,
      { status: "pass", blockerCount: 0, warningCount: 0 },
      {
        baseRef: base1,
        authorVendor: "google",
        reviewerVendor: "anthropic",
        reviewerModel: "claude-opus-5-5",
        effort: "medium",
      },
    );
    const passGh = makeMockGh([makeDeepseekComment(featSha, { verdict: "PASS", warnings: 0 })]);
    const dryClean = runPrMerge(dir, {
      prNumber: 45,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      dryRun: true,
      requiredChecks,
      execGh: passGh,
    });
    assert.equal(dryClean.ok, true, JSON.stringify(dryClean));
    assert.equal(dryClean.warningTriageHint, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("syncLocalMainAfterMerge switches clean checkout back to main, fast-forwards, and deletes merged source branch while skipping dirty/other checkouts", () => {
  const { dir, featSha } = initTempRepo();
  const bareOrigin = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pr-origin-"));
  try {
    runGit(bareOrigin, ["init", "--bare", "-b", "main"]);
    runGit(dir, ["remote", "add", "origin", bareOrigin]);
    runGit(dir, ["push", "origin", "main"]);
    runGit(dir, ["push", "origin", "feat/sample"]);

    fs.writeFileSync(path.join(dir, "untracked.tmp"), "dirty\n", "utf8");
    const dirtySkip = syncLocalMainAfterMerge(dir, { baseRef: "main", headRef: "feat/sample" });
    assert.equal(dirtySkip.synced, false);
    assert.match(dirtySkip.skippedReason ?? "", /未提交改动/);
    assert.equal(runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]), "feat/sample");
    fs.unlinkSync(path.join(dir, "untracked.tmp"));

    // Advance origin/main to simulate GitHub squash/merge, and verify unpushed local commit is preserved
    runGit(dir, ["push", "origin", `${featSha}:refs/heads/main`]);
    fs.writeFileSync(path.join(dir, "unpushed.txt"), "keep me\n", "utf8");
    runGit(dir, ["add", "unpushed.txt"]);
    runGit(dir, ["commit", "--no-gpg-sign", "-m", "chore: local unpushed commit"]);
    const unpushedSha = runGit(dir, ["rev-parse", "HEAD"]);
    const preservedUnpushed = syncLocalMainAfterMerge(dir, { baseRef: "main", headRef: "feat/sample", headSha: featSha });
    assert.equal(preservedUnpushed.synced, true, JSON.stringify(preservedUnpushed));
    assert.equal(preservedUnpushed.deletedBranch, null);
    assert.match(preservedUnpushed.skippedReason ?? "", /防丢未推送提交/);
    assert.equal(runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert.equal(runGit(dir, ["rev-parse", "refs/heads/feat/sample"]), unpushedSha);

    runGit(dir, ["checkout", "feat/sample"]);
    runGit(dir, ["reset", "--hard", featSha]);
    const synced = syncLocalMainAfterMerge(dir, { baseRef: "main", headRef: "feat/sample", headSha: featSha });
    assert.equal(synced.synced, true, JSON.stringify(synced));
    assert.equal(synced.deletedBranch, "feat/sample");
    assert.equal(runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert.equal(runGit(dir, ["rev-parse", "HEAD"]), featSha);
    assert.equal(runGit(dir, ["branch", "--list", "feat/sample"]), "");

    const alreadyOnMain = syncLocalMainAfterMerge(dir, { baseRef: "main", headRef: "feat/other" });
    assert.equal(alreadyOnMain.synced, false);
    assert.match(alreadyOnMain.skippedReason ?? "", /当前工作区位于 main/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bareOrigin, { recursive: true, force: true });
  }
});

test("unified default gate and --require-claude work identically across macOS and Cloud Devbox while keeping DeepSeek and CI strict", () => {
  assert.equal(isCloudDevboxEnv({ WXTZ_CLOUD_DEVBOX: "1" }, { platform: "darwin", fsExists: () => false }), false);
  assert.equal(
    isCloudDevboxEnv(
      { WXTZ_CLOUD_DEVBOX: "1", ANTIGRAVITY_APP_DATA_DIR: "/opt/antigravity" },
      { platform: "linux", fsExists: () => false },
    ),
    false,
  );
  assert.equal(
    isCloudDevboxEnv(
      { ANTIGRAVITY_APP_DATA_DIR: "/opt/antigravity" },
      { platform: "linux", fsExists: (p) => p === "/opt/antigravity/bin/run-repo-env.sh" },
    ),
    true,
  );
  assert.equal(
    isCloudDevboxEnv(
      { ANTIGRAVITY_APP_DATA_DIR: "/opt/antigravity" },
      { platform: "darwin", fsExists: () => true },
    ),
    false,
  );

  const parsed = parsePrMergeArgs(["77", "--cloud-deepseek-only", "--dry-run"]);
  assert.equal(parsed.prNumber, 77);
  assert.equal(parsed.cloudDeepseekOnly, true);
  assert.equal(parsed.dryRun, true);
  const parsedStrict = parsePrMergeArgs(["77", "--require-claude", "--dry-run"]);
  assert.equal(parsedStrict.requireClaude, true);

  const { dir, base1, featSha } = initTempRepo();
  const requiredChecks = ["check-a", "check-b"];
  try {
    const makeMockGh = (comments) => (args) => {
      if (args[0] === "api" && args[1] === "repos/ookiisparrow/wuxiantianzhen/pulls/77") {
        return JSON.stringify({
          number: 77,
          state: "open",
          draft: false,
          mergeable: true,
          mergeable_state: "clean",
          title: "chore(cloud): deepseek-only merge test",
          body: makeValidPrBody(),
          head: { sha: featSha, ref: "feat/sample" },
          base: { sha: base1, ref: "main" },
        });
      }
      if (args[0] === "api" && String(args[1]).includes("/check-runs")) {
        return JSON.stringify({ check_runs: makeGreenCheckRuns(requiredChecks) });
      }
      if (args[0] === "api" && args[1] === "--paginate") {
        return JSON.stringify([comments]);
      }
      if (args[0] === "pr" && args[1] === "merge") {
        return "Merged PR #77";
      }
      throw new Error(`Unexpected gh call: ${args.join(" ")}`);
    };

    const greenGh = makeMockGh([makeDeepseekComment(featSha, { verdict: "PASS", warnings: 0 })]);

    const localDefaultDryRun = runPrMerge(dir, {
      prNumber: 77,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      dryRun: true,
      platform: "darwin",
      fsExists: () => false,
      execGh: greenGh,
    });
    assert.equal(localDefaultDryRun.ok, true, JSON.stringify(localDefaultDryRun));
    assert.equal(localDefaultDryRun.reviewPolicy, "deepseek-only");
    assert.equal(localDefaultDryRun.claude?.skipped, true);
    assert.equal(localDefaultDryRun.deepseek?.status, "pass");
    assert.match(localDefaultDryRun.summary, /本地 Claude 按需可选/);

    const legacyAliasDryRun = runPrMerge(dir, {
      prNumber: 77,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      cloudDeepseekOnly: true,
      dryRun: true,
      platform: "darwin",
      fsExists: () => false,
      execGh: greenGh,
    });
    assert.equal(legacyAliasDryRun.ok, true, JSON.stringify(legacyAliasDryRun));
    assert.equal(legacyAliasDryRun.reviewPolicy, "deepseek-only");

    const optInStrictMissing = runPrMerge(dir, {
      prNumber: 77,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      requireClaude: true,
      dryRun: true,
      execGh: greenGh,
    });
    assert.equal(optInStrictMissing.ok, false);
    assert.equal(optInStrictMissing.stage, "claude-review");

    const missingDsGh = makeMockGh([]);
    const blockedNoDs = runPrMerge(dir, {
      prNumber: 77,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      dryRun: true,
      platform: "linux",
      fsExists: (p) => p === "/opt/antigravity/bin/run-repo-env.sh",
      execGh: missingDsGh,
    });
    assert.equal(blockedNoDs.ok, false);
    assert.equal(blockedNoDs.stage, "deepseek-review");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("syncLocalMainAfterMerge matches worktree branch names exactly and does not treat fix/ab as fix/a", () => {
  const calls = [];
  const execGit = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return "fix/a";
    if (args[0] === "status") return "";
    if (args[0] === "rev-parse" && args[1] === "refs/heads/fix/a") return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    if (args[0] === "fetch") return "";
    if (args[0] === "merge-base") return "";
    if (args[0] === "checkout") return "";
    if (args[0] === "merge") return "";
    if (args[0] === "worktree" && args[1] === "list") {
      return "worktree /tmp/wt-ab\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/fix/ab\n\n";
    }
    if (args[0] === "branch" && args[1] === "-D") return "";
    throw new Error(`Unexpected git args: ${args.join(" ")}`);
  };

  const res = syncLocalMainAfterMerge("/tmp/repo", {
    baseRef: "main",
    headRef: "fix/a",
    headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    execGit,
  });
  assert.equal(res.synced, true);
  assert.equal(res.deletedBranch, "fix/a");
  assert.ok(calls.includes("branch -D fix/a"));
});

test("parsePrMergeArgs supports --auto-update-behind and runPrMerge updates behind PR then merges on new SHA", () => {
  const parsed = parsePrMergeArgs(["88", "--auto-update-behind"]);
  assert.equal(parsed.prNumber, 88);
  assert.equal(parsed.autoUpdateBehind, true);

  const { dir, base1, featSha } = initTempRepo();
  const requiredChecks = ["check-a"];
  try {
    runGit(dir, ["checkout", "feat/sample"]);
    fs.writeFileSync(path.join(dir, "update-behind.txt"), "new head\n", "utf8");
    runGit(dir, ["add", "update-behind.txt"]);
    runGit(dir, ["commit", "--no-gpg-sign", "-m", "chore: updated behind head"]);
    const newSha = runGit(dir, ["rev-parse", "HEAD"]);
    runGit(dir, ["checkout", "main"]);

    let prFetchCount = 0;
    let updatedCalled = false;
    let waitedSha = null;
    const calls = [];
    const execGh = (args) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "repos/ookiisparrow/wuxiantianzhen/pulls/88") {
        prFetchCount += 1;
        const isBehind = !updatedCalled || prFetchCount === 1;
        const currentSha = updatedCalled ? newSha : featSha;
        return JSON.stringify({
          number: 88,
          state: "open",
          draft: false,
          mergeable: true,
          mergeable_state: isBehind ? "behind" : "clean",
          title: "chore(ci): auto update behind test",
          body: makeValidPrBody(),
          head: { sha: currentSha, ref: "feat/sample" },
          base: { sha: base1, ref: "main" },
        });
      }
      if (args[0] === "api" && args[1] === "-X" && args[2] === "PUT" && String(args[3]).endsWith("/update-branch")) {
        updatedCalled = true;
        return JSON.stringify({ message: "Updating pull request branch." });
      }
      if (args[0] === "api" && String(args[1]).includes("/check-runs")) {
        return JSON.stringify({ check_runs: makeGreenCheckRuns(requiredChecks) });
      }
      if (args[0] === "api" && args[1] === "--paginate") {
        return JSON.stringify([[makeDeepseekComment(newSha, { verdict: "PASS", warnings: 0 })]]);
      }
      if (args[0] === "pr" && args[1] === "merge") {
        return "Merged PR #88";
      }
      throw new Error(`Unexpected gh call: ${args.join(" ")}`);
    };

    const res = runPrMerge(dir, {
      prNumber: 88,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      autoUpdateBehind: true,
      sleepFn: () => {},
      pollIntervalMs: 1,
      headPollTimeoutMs: 10,
      reviewPollMs: 1,
      reviewTimeoutMs: 10,
      waitForChecksFn: (_prNum, sha) => {
        waitedSha = sha;
      },
      execGh,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.merged, true);
    assert.equal(res.updatedBranchCount, 1);
    assert.equal(res.headSha, newSha);
    assert.equal(waitedSha, newSha);
    const mergeCall = calls.find((c) => c[0] === "pr" && c[1] === "merge");
    assert.ok(mergeCall?.includes(newSha));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BP12-A2: withCrossWorktreeLock creates locks atomically, reaps dead/aged-corrupt locks safely, and returns structured timeouts", async () => {
  const runVerifyMod = await import(pathToFileURL(path.join(ROOT, "scripts/run-verify.mjs")).href);
  const { CrossWorktreeLockTimeoutError, runAllVerifyGates, withCrossWorktreeLock } = runVerifyMod;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-lock-reap-"));
  const lockPath = path.join(tmpDir, "test.lock");
  try {
    // 1. Atomic creation writes valid pid + nonce payload immediately
    let observed = null;
    withCrossWorktreeLock(lockPath, () => {
      observed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    });
    assert.equal(observed?.pid, process.pid);
    assert.equal(typeof observed?.nonce, "string");
    assert.ok(observed.nonce.length >= 8);
    assert.equal(fs.existsSync(lockPath), false);

    // 2. Dead-PID lock is reaped and re-acquired cleanly
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, nonce: "dead" }), "utf8");
    let ranAfterDead = false;
    withCrossWorktreeLock(lockPath, () => { ranAfterDead = true; }, {
      pollMs: 5,
      maxWaitMs: 200,
      isPidAlive: () => false,
    });
    assert.equal(ranAfterDead, true);
    assert.equal(fs.existsSync(lockPath), false);

    // 3. Fresh corrupt lock within corruptGraceMs is NOT prematurely reaped and throws CrossWorktreeLockTimeoutError
    fs.writeFileSync(lockPath, "{broken", "utf8");
    assert.throws(
      () => withCrossWorktreeLock(lockPath, () => {}, { maxWaitMs: 40, pollMs: 10, corruptGraceMs: 60_000 }),
      (err) => err instanceof CrossWorktreeLockTimeoutError && err.code === "LOCK_TIMEOUT",
    );
    assert.equal(fs.existsSync(lockPath), true);

    // 4. Aged corrupt lock past corruptGraceMs IS reaped and re-acquired cleanly
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    let ranAfterCorrupt = false;
    withCrossWorktreeLock(lockPath, () => { ranAfterCorrupt = true; }, {
      maxWaitMs: 200,
      pollMs: 5,
      corruptGraceMs: 1_000,
    });
    assert.equal(ranAfterCorrupt, true);
    assert.equal(fs.existsSync(lockPath), false);

    // 5. runAllVerifyGates returns structured failure instead of throwing on lock timeout
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce: "live" }), "utf8");
    const verifyRes = runAllVerifyGates(tmpDir, {
      lockPath,
      lockOpts: { maxWaitMs: 30, pollMs: 10 },
    });
    assert.deepEqual(verifyRes, { ok: false, exitCode: 1, steps: [], receipt: null });

    // 6. runPrMerge returns structured merge-lock failure instead of throwing on lock timeout
    const { dir, base1, featSha } = initTempRepo();
    try {
      const mergeRes = runPrMerge(dir, {
        prNumber: 42,
        ownerRepo: "ookiisparrow/wuxiantianzhen",
        lockPath,
        lockOpts: { maxWaitMs: 30, pollMs: 10 },
        execGh: () => { throw new Error("should not call gh while lock held"); },
      });
      assert.equal(mergeRes.ok, false);
      assert.equal(mergeRes.stage, "merge-lock");
      assert.match(mergeRes.summary, /Timed out waiting for cross-worktree lock/);

      // 7. Default waitForChecksFn forwards checksWatchTimeoutMs to execGh
      runGit(dir, ["checkout", "feat/sample"]);
      fs.writeFileSync(path.join(dir, "watch-timeout.txt"), "new\n", "utf8");
      runGit(dir, ["add", "watch-timeout.txt"]);
      runGit(dir, ["commit", "--no-gpg-sign", "-m", "chore: watch timeout"]);
      const nextSha = runGit(dir, ["rev-parse", "HEAD"]);
      runGit(dir, ["checkout", "main"]);
      let updated = false;
      let watchTimeoutSeen = null;
      const watchGh = (args, execOpts) => {
        if (args[0] === "pr" && args[1] === "checks") {
          watchTimeoutSeen = execOpts?.timeoutMs ?? null;
          return "";
        }
        if (args[0] === "api" && args[1] === "repos/ookiisparrow/wuxiantianzhen/pulls/91") {
          return JSON.stringify({
            number: 91,
            state: "open",
            draft: false,
            mergeable: true,
            mergeable_state: updated ? "clean" : "behind",
            title: "chore(ci): watch timeout",
            body: makeValidPrBody(),
            head: { sha: updated ? nextSha : featSha, ref: "feat/sample" },
            base: { sha: base1, ref: "main" },
          });
        }
        if (args[0] === "api" && args[1] === "-X" && args[2] === "PUT") {
          updated = true;
          return "{}";
        }
        if (args[0] === "api" && String(args[1]).includes("/check-runs")) {
          return JSON.stringify({ check_runs: makeGreenCheckRuns(["check-a"]) });
        }
        if (args[0] === "api" && args[1] === "--paginate") {
          return JSON.stringify([[makeDeepseekComment(nextSha)]]);
        }
        if (args[0] === "pr" && args[1] === "merge") return "Merged";
        throw new Error(`Unexpected gh call: ${args.join(" ")}`);
      };
      const watchRes = runPrMerge(dir, {
        prNumber: 91,
        ownerRepo: "ookiisparrow/wuxiantianzhen",
        requiredChecks: ["check-a"],
        autoUpdateBehind: true,
        checksWatchTimeoutMs: 42_000,
        sleepFn: () => {},
        pollIntervalMs: 1,
        headPollTimeoutMs: 10,
        reviewPollMs: 1,
        reviewTimeoutMs: 10,
        execGh: watchGh,
      });
      assert.equal(watchRes.ok, true, JSON.stringify(watchRes));
      assert.equal(watchTimeoutSeen, 42_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("evaluateDeepseekPrComment and runPrMerge validate PASS_WITH_ARBITRATION against real OWNER /wxtz-arbitrate comments and git tree blobs", async () => {
  const ciMod = await import(pathToFileURL(path.join(ROOT, "scripts/ci-ai-review.mjs")).href);
  const gateMod = await import(pathToFileURL(path.join(ROOT, "scripts/ai-review-gate.mjs")).href);
  const { dir, base1, featSha } = initTempRepo();
  const requiredChecks = ["check-a", "check-b"];
  try {
    const gated = gateMod.applyAiReviewGate([
      {
        scope: "introduced",
        severity: "blocker",
        file: "app.ts",
        line: 1,
        category: "correctness",
        title: "False positive on app.ts",
        detail: "Detail.",
        suggestion: "Suggestion.",
      },
    ]);
    const fid = gated.findings[0].findingId;
    const baseVerdict = {
      kind: "reviewed",
      ok: false,
      exitCode: 1,
      status: "block",
      summary: "1 blocker",
      baseFindings: gated.findings,
      findings: gated.findings,
      blockers: gated.blockers,
      warnings: [],
      meta: {
        model: "deepseek-reasoner",
        chunkCount: 1,
        reviewedChunkCount: 1,
        cappedChunkCount: 0,
        truncatedBytes: 0,
        downgradedCount: 0,
        outsideDiffFileCount: 0,
      },
    };
    const validOwnerComment = {
      id: 201,
      user: { login: "ookiisparrow", type: "User" },
      author_association: "OWNER",
      body: `/wxtz-arbitrate head_sha=${featSha} finding_id=${fid} verdict=false_positive evidence_type=code_ref evidence_ref=app.ts:1 reason="Verified constant export v=1 in app.ts matches contract."`,
    };
    const arbEval = ciMod.evaluateOwnerArbitrationComments([validOwnerComment], {
      headSha: featSha,
      rootDir: dir,
    });
    const arbVerdict = ciMod.applyOwnerArbitrationsToVerdict(baseVerdict, arbEval);
    const botBody = ciMod.formatPrReviewComment(arbVerdict, { model: "deepseek-reasoner", headSha: featSha });
    const botComment = {
      id: 202,
      user: { login: "github-actions[bot]", type: "Bot" },
      author_association: "NONE",
      body: botBody,
    };

    const greenChecks = makeGreenCheckRuns(requiredChecks);
    const expectedDigest = ciMod.extractReviewStateDigestFromCommentBody(botBody);
    const pinnedChecks = greenChecks.map((r) =>
      r.name === "AI PR 自动审查（Advisory）"
        ? { ...r, app: { id: 15368, slug: "github-actions" }, external_id: `wxtz-ai-review-state:${expectedDigest}` }
        : r,
    );
    const okEval = evaluateDeepseekPrComment({
      comments: [validOwnerComment, botComment],
      headSha: featSha,
      checkRuns: pinnedChecks,
      rootDir: dir,
    });
    assert.equal(okEval.ok, true, JSON.stringify(okEval));
    assert.equal(okEval.status, "pass_with_arbitration");
    assert.equal(okEval.arbitratedBlockers, 1);

    const tamperedCheckDigest = greenChecks.map((r) =>
      r.name === "AI PR 自动审查（Advisory）"
        ? { ...r, app: { id: 15368, slug: "github-actions" }, external_id: `wxtz-ai-review-state:${"0".repeat(64)}` }
        : r,
    );
    assert.equal(
      evaluateDeepseekPrComment({
        comments: [validOwnerComment, botComment],
        headSha: featSha,
        checkRuns: tamperedCheckDigest,
        rootDir: dir,
      }).ok,
      false,
    );
    assert.equal(
      evaluateDeepseekPrComment({
        comments: [
          validOwnerComment,
          { ...botComment, performed_via_github_app: { id: 99999, slug: "forged-app" } },
        ],
        headSha: featSha,
        checkRuns: pinnedChecks,
        rootDir: dir,
      }).ok,
      false,
    );

    const stitchBlocked = evaluateDeepseekPrComment({
      comments: [validOwnerComment, botComment],
      headSha: featSha,
      checkRuns: greenChecks,
      rootDir: dir,
      allowArbitration: false,
    });
    assert.equal(stitchBlocked.ok, false);
    assert.match(stitchBlocked.reason, /Stitch/);

    assert.equal(
      evaluateDeepseekPrComment({
        comments: [botComment],
        headSha: featSha,
        checkRuns: greenChecks,
        rootDir: dir,
      }).ok,
      false,
    );
    assert.equal(
      evaluateDeepseekPrComment({
        comments: [{ ...validOwnerComment, author_association: "MEMBER" }, botComment],
        headSha: featSha,
        checkRuns: greenChecks,
        rootDir: dir,
      }).ok,
      false,
    );
    const badPathOwner = {
      ...validOwnerComment,
      body: `/wxtz-arbitrate head_sha=${featSha} finding_id=${fid} verdict=false_positive evidence_type=code_ref evidence_ref=missing-file.ts:1 reason="Pointing to nonexistent file in commit tree must fail."`,
    };
    assert.equal(
      evaluateDeepseekPrComment({
        comments: [badPathOwner, botComment],
        headSha: featSha,
        checkRuns: greenChecks,
        rootDir: dir,
      }).ok,
      false,
    );

    const mergeRes = runPrMerge(dir, {
      prNumber: 95,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      dryRun: true,
      execGh: (args) => {
        if (args[0] === "api" && args[1] === "repos/ookiisparrow/wuxiantianzhen/pulls/95") {
          return JSON.stringify({
            number: 95,
            state: "open",
            draft: false,
            mergeable: true,
            mergeable_state: "clean",
            title: "feat(ci): merge with owner arbitration",
            body: makeValidPrBody(),
            head: { sha: featSha, ref: "feat/sample" },
            base: { sha: base1, ref: "main" },
          });
        }
        if (args[0] === "api" && String(args[1]).includes("/check-runs")) {
          return JSON.stringify({ check_runs: greenChecks });
        }
        if (args[0] === "api" && args[1] === "--paginate") {
          return JSON.stringify([[validOwnerComment, botComment]]);
        }
        throw new Error(`Unexpected gh call: ${args.join(" ")}`);
      },
    });
    assert.equal(mergeRes.ok, true, JSON.stringify(mergeRes));
    assert.equal(mergeRes.deepseek.status, "pass_with_arbitration");

    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.copyFileSync(
      path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."), "scripts/stitch-territory.json"),
      path.join(dir, "scripts/stitch-territory.json"),
    );
    const stitchPrMergeBlocked = runPrMerge(dir, {
      prNumber: 96,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      dryRun: true,
      execGh: (args) => {
        if (args[0] === "api" && args[1] === "repos/ookiisparrow/wuxiantianzhen/pulls/96") {
          return JSON.stringify({
            number: 96,
            state: "open",
            draft: false,
            mergeable: true,
            mergeable_state: "clean",
            user: { login: "google-labs-stitch[bot]", type: "Bot" },
            title: "feat(admin): stitch ui tweak",
            body: makeValidPrBody(),
            head: { sha: featSha, ref: "stitch/auto-ui" },
            base: { sha: base1, ref: "main" },
          });
        }
        if (args[0] === "api" && String(args[1]).includes("/check-runs")) {
          return JSON.stringify({ check_runs: pinnedChecks });
        }
        if (args[0] === "api" && args[1] === "--paginate") {
          return JSON.stringify([[validOwnerComment, botComment]]);
        }
        throw new Error(`Unexpected gh call: ${args.join(" ")}`);
      },
    });
    assert.equal(stitchPrMergeBlocked.ok, false);
    assert.equal(stitchPrMergeBlocked.stage, "deepseek-review");
    assert.match(stitchPrMergeBlocked.summary, /PASS_WITH_ARBITRATION/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runPrMerge autoClaudeQuota runs after CI+DeepSeek, enforces 3 tiers, blocks on blocker, reuses receipt, and stays dry on --dry-run", () => {
  const { dir, base1, featSha } = initTempRepo();
  const requiredChecks = ["check-a", "check-b"];
  try {
    const makeGh = ({ checkRuns = makeGreenCheckRuns(requiredChecks), comments = [makeDeepseekComment(featSha, { verdict: "PASS", warnings: 0 })] } = {}) => (args) => {
      if (args[0] === "api" && args[1] === "repos/ookiisparrow/wuxiantianzhen/pulls/88") {
        return JSON.stringify({
          number: 88,
          state: "open",
          draft: false,
          mergeable: true,
          mergeable_state: "clean",
          title: "feat(cloud): quota auto-review test",
          body: makeValidPrBody(),
          head: { sha: featSha, ref: "feat/sample" },
          base: { sha: base1, ref: "main" },
        });
      }
      if (args[0] === "api" && String(args[1]).includes("/check-runs")) {
        return JSON.stringify({ check_runs: checkRuns });
      }
      if (args[0] === "api" && args[1] === "--paginate") {
        return JSON.stringify([comments]);
      }
      if (args[0] === "pr" && args[1] === "merge") {
        return "Merged PR #88";
      }
      throw new Error(`Unexpected gh call: ${args.join(" ")}`);
    };

    let probes = 0;
    let runnerCalls = 0;
    const baseOpts = {
      prNumber: 88,
      ownerRepo: "ookiisparrow/wuxiantianzhen",
      requiredChecks,
      platform: "darwin",
      fsExists: () => false,
      autoClaudeQuota: true,
    };

    const failCi = runPrMerge(dir, {
      ...baseOpts,
      execGh: makeGh({ checkRuns: [{ id: 1, name: "check-a", status: "completed", conclusion: "failure" }] }),
      quotaProbe: () => { probes += 1; return { ok: true, tier: "abundant", weeklyRemaining: 0.9, fiveHourRemaining: 0.9 }; },
      autoClaudeRunner: () => { runnerCalls += 1; return { kind: "reviewed", status: "pass", blockers: [], warnings: [], meta: { reviewerVendor: "anthropic", reviewerModel: "claude-sonnet-5-5", effort: "medium", chunkCount: 1, truncatedBytes: 0 } }; },
    });
    assert.equal(failCi.ok, false);
    assert.equal(failCi.stage, "remote-ci");
    assert.equal(probes, 0);
    assert.equal(runnerCalls, 0);

    const failDs = runPrMerge(dir, {
      ...baseOpts,
      execGh: makeGh({ comments: [makeDeepseekComment(featSha, { verdict: "BLOCK", blockers: 1 })] }),
      quotaProbe: () => { probes += 1; return { ok: true, tier: "abundant", weeklyRemaining: 0.9, fiveHourRemaining: 0.9 }; },
      autoClaudeRunner: () => { runnerCalls += 1; return { kind: "reviewed", status: "pass", blockers: [], warnings: [], meta: { reviewerVendor: "anthropic", reviewerModel: "claude-sonnet-5-5", effort: "medium", chunkCount: 1, truncatedBytes: 0 } }; },
    });
    assert.equal(failDs.ok, false);
    assert.equal(failDs.stage, "deepseek-review");
    assert.equal(probes, 0);
    assert.equal(runnerCalls, 0);

    const dryRunRes = runPrMerge(dir, {
      ...baseOpts,
      dryRun: true,
      execGh: makeGh(),
      quotaProbe: () => { probes += 1; return { ok: true, tier: "abundant", weeklyRemaining: 0.9, fiveHourRemaining: 0.9 }; },
      autoClaudeRunner: () => { runnerCalls += 1; throw new Error("must not run in dry-run"); },
    });
    assert.equal(dryRunRes.ok, true, JSON.stringify(dryRunRes));
    assert.equal(dryRunRes.claude.pendingAutoRunOnMerge, true);
    assert.equal(probes, 1);
    assert.equal(runnerCalls, 0);

    const reserveRes = runPrMerge(dir, {
      ...baseOpts,
      dryRun: true,
      execGh: makeGh(),
      quotaProbe: () => ({ ok: true, tier: "reserve", weeklyRemaining: 0.1, fiveHourRemaining: 0.8 }),
      autoClaudeRunner: () => { runnerCalls += 1; throw new Error("must not run in reserve"); },
    });
    assert.equal(reserveRes.ok, true, JSON.stringify(reserveRes));
    assert.equal(reserveRes.reviewPolicy, "deepseek-only");
    assert.equal(reserveRes.claude.skipped, true);
    assert.equal(reserveRes.claude.reason, "quota_reserve_floor_reached");
    assert.equal(runnerCalls, 0);

    const conserveLowRes = runPrMerge(dir, {
      ...baseOpts,
      dryRun: true,
      execGh: makeGh(),
      quotaProbe: () => ({ ok: true, tier: "conserve", weeklyRemaining: 0.25, fiveHourRemaining: 0.5 }),
      autoClaudeRunner: () => { runnerCalls += 1; throw new Error("must not run on low-risk conserve"); },
    });
    assert.equal(conserveLowRes.ok, true, JSON.stringify(conserveLowRes));
    assert.equal(conserveLowRes.claude.skipped, true);
    assert.equal(conserveLowRes.claude.reason, "quota_conserve_low_risk_skipped");
    assert.equal(runnerCalls, 0);

    const blockRes = runPrMerge(dir, {
      ...baseOpts,
      execGh: makeGh(),
      quotaProbe: () => ({ ok: true, tier: "abundant", weeklyRemaining: 0.9, fiveHourRemaining: 0.9 }),
      autoClaudeRunner: () => ({
        kind: "reviewed",
        status: "block",
        summary: "Found race condition",
        blockers: [{ file: "feature.ts", line: 1, title: "bad invariant" }],
        warnings: [],
        meta: { reviewerVendor: "anthropic", reviewerModel: "claude-sonnet-5-5", effort: "medium", chunkCount: 1, truncatedBytes: 0 },
      }),
    });
    assert.equal(blockRes.ok, false);
    assert.equal(blockRes.stage, "claude-review");
    assert.equal(blockRes.claude.status, "block");
    assert.equal(blockRes.claude.blockers, 1);

    const cleanDirObj = initTempRepo();
    try {
      const cleanBase = cleanDirObj.base1;
      const cleanFeat = cleanDirObj.featSha;
      let cleanRunnerCalls = 0;
      const cleanGh = (args) => {
        if (args[0] === "api" && args[1] === "repos/ookiisparrow/wuxiantianzhen/pulls/89") {
          return JSON.stringify({
            number: 89,
            state: "open",
            draft: false,
            mergeable: true,
            mergeable_state: "clean",
            title: "feat(cloud): clean auto-claude merge",
            body: makeValidPrBody(),
            head: { sha: cleanFeat, ref: "feat/sample" },
            base: { sha: cleanBase, ref: "main" },
          });
        }
        if (args[0] === "api" && String(args[1]).includes("/check-runs")) {
          return JSON.stringify({ check_runs: makeGreenCheckRuns(requiredChecks) });
        }
        if (args[0] === "api" && args[1] === "--paginate") {
          return JSON.stringify([[makeDeepseekComment(cleanFeat, { verdict: "PASS", warnings: 0 })]]);
        }
        if (args[0] === "pr" && args[1] === "merge") {
          return "Merged PR #89";
        }
        throw new Error(`Unexpected gh call: ${args.join(" ")}`);
      };
      const cleanOpts = {
        prNumber: 89,
        ownerRepo: "ookiisparrow/wuxiantianzhen",
        requiredChecks,
        platform: "darwin",
        fsExists: () => false,
        autoClaudeQuota: true,
        execGh: cleanGh,
        quotaProbe: () => ({ ok: true, tier: "abundant", weeklyRemaining: 0.9, fiveHourRemaining: 0.9 }),
        autoClaudeRunner: () => {
          cleanRunnerCalls += 1;
          return {
            kind: "reviewed",
            status: "pass",
            summary: "Looks good",
            blockers: [],
            warnings: [],
            meta: { reviewerVendor: "anthropic", reviewerModel: "claude-sonnet-5-5", effort: "medium", chunkCount: 1, truncatedBytes: 0 },
          };
        },
      };

      const mergedFirst = runPrMerge(cleanDirObj.dir, cleanOpts);
      assert.equal(mergedFirst.ok, true, JSON.stringify(mergedFirst));
      assert.equal(mergedFirst.reviewPolicy, "dual-llm");
      assert.equal(mergedFirst.claude.quotaTier, "abundant");
      assert.equal(cleanRunnerCalls, 1);

      const mergedSecond = runPrMerge(cleanDirObj.dir, cleanOpts);
      assert.equal(mergedSecond.ok, true, JSON.stringify(mergedSecond));
      assert.equal(mergedSecond.reviewPolicy, "dual-llm");
      assert.equal(cleanRunnerCalls, 1);
    } finally {
      fs.rmSync(cleanDirObj.dir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


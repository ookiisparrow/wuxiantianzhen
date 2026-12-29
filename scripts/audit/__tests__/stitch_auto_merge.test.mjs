import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SCRIPT_PATH = path.join(ROOT, "scripts/stitch-auto-merge.mjs");
const WORKFLOW_PATH = path.join(ROOT, ".github/workflows/stitch-auto-merge.yml");

const autoMergeMod = await import(pathToFileURL(SCRIPT_PATH).href);
const remoteCiMod = await import(pathToFileURL(path.join(ROOT, "scripts/check-remote-ci.mjs")).href);
const prMergeMod = await import(pathToFileURL(path.join(ROOT, "scripts/pr-merge.mjs")).href);

const {
  CORE_DOMAIN_PROTECTED_FILES,
  deleteRemoteStitchBranch,
  evaluateAndMaybeMergePr,
  evaluateProtectedChanges,
  maybeSyncOldestBehindStitchPr,
  parseCodeownersPatterns,
  parseStitchAutoMergeArgs,
  queryOpenPrimaryPrs,
  resolveCandidatePrNumbers,
} = autoMergeMod;
const { loadRequiredCiChecks } = remoteCiMod;
const { DEEPSEEK_CHECK_RUN_NAME } = prMergeMod;

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);
const OWNER_REPO = "ookiisparrow/wuxiantianzhen";
const REQUIRED_VERIFY_CHECKS = loadRequiredCiChecks(ROOT);

function makeValidPrBody() {
  return [
    "## Why",
    "Routine UI fix from Stitch Loop.",
    "- Related issue: N/A",
    "",
    "## What changed",
    "- Updated admin console label formatting.",
    "",
    "## Scope",
    "- `packages/admin/src/views/demo.js` only.",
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

function makePr(overrides = {}) {
  return {
    number: 201,
    state: "open",
    draft: false,
    title: "feat(admin): polish table spacing",
    body: makeValidPrBody(),
    mergeable: true,
    mergeable_state: "clean",
    changed_files: 1,
    user: { login: "google-labs-stitch[bot]", type: "Bot" },
    head: {
      sha: HEAD_SHA,
      ref: "stitch/polish-table",
      repo: { full_name: OWNER_REPO, fork: false },
    },
    base: {
      sha: BASE_SHA,
      ref: "main",
      repo: { full_name: OWNER_REPO, fork: false },
    },
    ...overrides,
  };
}

function makeAllGreenCheckRuns(overrides = {}) {
  const runs = REQUIRED_VERIFY_CHECKS.map((name, idx) => ({
    id: idx + 1,
    name,
    status: "completed",
    conclusion: "success",
  }));
  runs.push({
    id: 100,
    name: DEEPSEEK_CHECK_RUN_NAME,
    status: "completed",
    conclusion: "success",
    ...overrides.deepseekRun,
  });
  return runs;
}

function makeDeepseekComment(headSha = HEAD_SHA, overrides = {}) {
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
    id: overrides.id ?? 501,
    user: overrides.user ?? { login: "github-actions[bot]", type: "Bot" },
    body: [
      "<!-- wxtz-ci-ai-review -->",
      `### AI PR Review — ${verdict}`,
      "",
      `- model=\`${model}\` | chunks=${chunks} | truncatedBytes=${truncatedBytes} | blockers=${blockers} | warnings=${warnings} | downgraded=${downgraded} | commit=\`${commit}\``,
      extra,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

function createMockGh({
  prResponses,
  files = [{ filename: "packages/admin/src/views/demo.js", status: "modified", additions: 1, deletions: 0, patch: "+const x = 1;" }],
  checkRuns = makeAllGreenCheckRuns(),
  comments = [makeDeepseekComment()],
  mergeError = null,
} = {}) {
  const calls = [];
  let prCallCount = 0;
  const prList = Array.isArray(prResponses) ? prResponses : [prResponses ?? makePr()];

  const execGh = (args) => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "merge") {
      if (mergeError) throw mergeError;
      return "Merged";
    }
    if (args[0] === "api" && args[1] === "-X") {
      return "{}";
    }
    const endpoint = args[args.length - 1];
    if (endpoint.includes("/pulls/") && endpoint.includes("/files")) {
      return JSON.stringify([files]);
    }
    if (endpoint.includes("/pulls/")) {
      const idx = Math.min(prCallCount, prList.length - 1);
      prCallCount += 1;
      return JSON.stringify(prList[idx]);
    }
    if (endpoint.includes("/check-runs")) {
      return JSON.stringify([{ check_runs: checkRuns }]);
    }
    if (endpoint.includes("/comments")) {
      return JSON.stringify([comments]);
    }
    throw new Error(`Unexpected gh invocation: ${args.join(" ")}`);
  };
  return { execGh, calls };
}

test("stitch-auto-merge workflow contract: triggers, trusted checkout, permissions, and no --admin/--rebase", () => {
  assert.equal(fs.existsSync(WORKFLOW_PATH), true, "Expected .github/workflows/stitch-auto-merge.yml to exist");
  const wfText = fs.readFileSync(WORKFLOW_PATH, "utf8");
  assert.match(wfText, /workflow_run:/);
  assert.match(wfText, /-\s*Verify\b/);
  assert.match(wfText, /-\s*AI PR Review\b/);
  assert.match(wfText, /types:\s*\n\s*-\s*completed/);
  assert.match(wfText, /github\.event\.workflow_run\.conclusion\s*==\s*'success'/);
  assert.match(
    wfText,
    /\(github\.event\.workflow_run\.event\s*==\s*'pull_request'\s*\|\|\s*github\.event\.workflow_run\.event\s*==\s*'pull_request_target'\s*\|\|\s*github\.event\.workflow_run\.event\s*==\s*'workflow_run'\)/,
  );
  assert.match(wfText, /github\.event\.workflow_run\.head_repository\.full_name\s*==\s*github\.repository/);
  assert.match(wfText, /ref:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/);
  assert.match(wfText, /node scripts\/stitch-auto-merge\.mjs/);
  assert.doesNotMatch(wfText, /--admin\b/);
  assert.doesNotMatch(wfText, /--rebase\b/);
  assert.equal(REQUIRED_VERIFY_CHECKS.length, 3);
});

test("stitch-auto-merge CLI parser forbids --admin and --rebase", () => {
  assert.throws(() => parseStitchAutoMergeArgs(["--pr", "12", "--admin"]), /严禁使用 --admin/);
  assert.throws(() => parseStitchAutoMergeArgs(["--pr", "12", "--rebase"]), /严禁使用 --rebase/);
  const parsed = parseStitchAutoMergeArgs(["--pr=42", "--repo=a/b", "--dry-run", "--json"]);
  assert.deepEqual(parsed, {
    prNumber: 42,
    ownerRepo: "a/b",
    defaultBranch: null,
    dryRun: true,
    json: true,
    help: false,
  });
});

test("evaluateProtectedChanges blocks all CODEOWNERS paths, archive, ratchet baseline, SYNC_COMMIT, and core domain files", () => {
  const codeownersText = fs.readFileSync(path.join(ROOT, ".github/CODEOWNERS"), "utf8");
  const patterns = parseCodeownersPatterns(codeownersText);
  assert.ok(patterns.length >= 18, `Expected >= 18 CODEOWNERS patterns, got ${patterns.length}`);

  const mustBlockSamples = [
    ".oxlintrc.json",
    "packages/admin/.oxlintrc.json",
    "scripts/audit/ratchet-baseline.json",
    "scripts/audit/ratchet.mjs",
    "scripts/lint/wxtz-oxlint-plugin.mjs",
    "scripts/formal/check-payout-settlement.mjs",
    "formal/payout-settlement/PayoutSettlement.tla",
    "scripts/run-verify.mjs",
    "scripts/verify-receipt.mjs",
    "scripts/pre-commit-guard.mjs",
    "scripts/pre-push-guard.mjs",
    "scripts/pr-merge.mjs",
    "scripts/stitch-auto-merge.mjs",
    "scripts/check-remote-ci.mjs",
    "scripts/check-pr-metadata.mjs",
    "scripts/ai-review-receipt.mjs",
    ".github/workflows/verify.yml",
    ".github/workflows/ai-review.yml",
    ".github/workflows/stitch-auto-merge.yml",
    ".github/CODEOWNERS",
    ".githooks/pre-push",
    ".agents/hooks.json",
    "scripts/ai-review.mjs",
    "scripts/ai-review-gate.mjs",
    "scripts/ci-ai-review.mjs",
    "scripts/ai-review-schema.json",
    "archive/2026-11-22-pre-project/legacy.js",
    ...CORE_DOMAIN_PROTECTED_FILES,
  ];

  for (const samplePath of mustBlockSamples) {
    const res = evaluateProtectedChanges({
      rootDir: ROOT,
      files: [{ filename: samplePath, patch: "+// edit" }],
      changedFilesCount: 1,
    });
    assert.equal(res.ok, false, `Expected protected path to be blocked: ${samplePath}`);
  }

  // Renamed away from protected path must still be blocked
  const renamedRes = evaluateProtectedChanges({
    rootDir: ROOT,
    files: [{ filename: "packages/admin/src/innocent.ts", previous_filename: "packages/cloud/src/kit/ledger.ts", patch: "" }],
    changedFilesCount: 1,
  });
  assert.equal(renamedRes.ok, false);

  // SYNC_COMMIT diff must be blocked even on unexpected path
  const syncCommitRes = evaluateProtectedChanges({
    rootDir: ROOT,
    files: [{ filename: "scripts/custom.mjs", patch: '+export const SYNC_COMMIT = "abcdef1";' }],
    changedFilesCount: 1,
  });
  assert.equal(syncCommitRes.ok, false);
  assert.ok(syncCommitRes.violations.some((v) => v.rule === "formal-sync-commit"));

  // Truncated or empty file list fails closed
  assert.equal(
    evaluateProtectedChanges({ rootDir: ROOT, files: [], changedFilesCount: 0 }).ok,
    false,
  );
  assert.equal(
    evaluateProtectedChanges({
      rootDir: ROOT,
      files: [{ filename: "packages/admin/src/views/demo.js", patch: "+1" }],
      changedFilesCount: 2,
    }).ok,
    false,
  );

  // Regular Territory-S low-risk files pass
  const okRes = evaluateProtectedChanges({
    rootDir: ROOT,
    files: [
      { filename: "packages/admin/src/views/demo.js", patch: "+export const ok = true;" },
      { filename: "packages/mp-weaver/pages/home/index.ts", patch: "+export const label = 'ok';" },
      { filename: "packages/admin/src/styles.css", patch: "+.demo { color: inherit; }" },
    ],
    changedFilesCount: 3,
  });
  assert.equal(okRes.ok, true, JSON.stringify(okRes));

  // Sibling scripts outside scripts/audit/ are now blocked via CODEOWNERS /scripts/
  const scriptRes = evaluateProtectedChanges({
    rootDir: ROOT,
    files: [{ filename: "scripts/audit-prepaid-yarn.ts", patch: "+// edit" }],
    changedFilesCount: 1,
  });
  assert.equal(scriptRes.ok, false);
});

test("resolveCandidatePrNumbers accepts success/failure workflow_run, skips forks/cancelled/non-PR events, and falls back to pulls API", () => {
  const cancelledRun = resolveCandidatePrNumbers({
    ownerRepo: OWNER_REPO,
    eventName: "workflow_run",
    eventPayload: {
      workflow_run: {
        name: "Verify",
        conclusion: "cancelled",
        event: "pull_request",
        head_sha: HEAD_SHA,
        head_repository: { full_name: OWNER_REPO },
      },
    },
    execGh: () => {
      throw new Error("should not call gh");
    },
  });
  assert.deepEqual(cancelledRun.prNumbers, []);
  assert.match(cancelledRun.skipReason ?? "", /非 success\/failure/);

  const failedRun = resolveCandidatePrNumbers({
    ownerRepo: OWNER_REPO,
    eventName: "workflow_run",
    eventPayload: {
      workflow_run: {
        name: "Verify",
        conclusion: "failure",
        event: "pull_request",
        head_sha: HEAD_SHA,
        head_repository: { full_name: OWNER_REPO },
        pull_requests: [{ number: 399, head: { sha: HEAD_SHA } }],
      },
    },
    execGh: () => {
      throw new Error("should not call gh");
    },
  });
  assert.deepEqual(failedRun.prNumbers, [399]);

  const forkRun = resolveCandidatePrNumbers({
    ownerRepo: OWNER_REPO,
    eventName: "workflow_run",
    eventPayload: {
      workflow_run: {
        name: "Verify",
        conclusion: "success",
        event: "pull_request",
        head_sha: HEAD_SHA,
        head_repository: { full_name: "attacker/wuxiantianzhen" },
      },
    },
    execGh: () => {
      throw new Error("should not call gh");
    },
  });
  assert.deepEqual(forkRun.prNumbers, []);
  assert.match(forkRun.skipReason ?? "", /Fork/);

  const fallbackCalls = [];
  const fallbackRes = resolveCandidatePrNumbers({
    ownerRepo: OWNER_REPO,
    eventName: "workflow_run",
    eventPayload: {
      workflow_run: {
        name: "AI PR Review",
        conclusion: "success",
        event: "pull_request",
        head_sha: HEAD_SHA,
        head_branch: "feat/stitch-ui",
        head_repository: { full_name: OWNER_REPO },
        pull_requests: [],
      },
    },
    execGh: (args) => {
      fallbackCalls.push(args);
      return JSON.stringify([
        [
          { number: 301, head: { sha: HEAD_SHA, repo: { full_name: OWNER_REPO, fork: false } } },
          { number: 302, head: { sha: "c".repeat(40), repo: { full_name: OWNER_REPO, fork: false } } },
        ],
      ]);
    },
  });
  assert.deepEqual(fallbackRes.prNumbers, [301]);
  assert.equal(fallbackCalls.length, 1);
  assert.match(fallbackCalls[0][3], /head=ookiisparrow:feat%2Fstitch-ui/);

  const prtRun = resolveCandidatePrNumbers({
    ownerRepo: OWNER_REPO,
    eventName: "workflow_run",
    eventPayload: {
      workflow_run: {
        name: "AI PR Review",
        conclusion: "success",
        event: "pull_request_target",
        head_sha: BASE_SHA,
        head_branch: "main",
        head_repository: { full_name: OWNER_REPO },
        pull_requests: [{ number: 412, head: { sha: HEAD_SHA } }],
      },
    },
    execGh: () => {
      throw new Error("should not call gh when pull_requests payload lists PR");
    },
  });
  assert.deepEqual(prtRun.prNumbers, [412]);

  const wfrRun = resolveCandidatePrNumbers({
    ownerRepo: OWNER_REPO,
    eventName: "workflow_run",
    eventPayload: {
      workflow_run: {
        name: "AI PR Review",
        conclusion: "success",
        event: "workflow_run",
        head_sha: BASE_SHA,
        head_branch: "main",
        head_repository: { full_name: OWNER_REPO },
        pull_requests: [],
      },
    },
    execGh: () =>
      JSON.stringify([
        [
          { number: 418, draft: false, head: { sha: HEAD_SHA, repo: { full_name: OWNER_REPO, fork: false } } },
          { number: 419, draft: true, head: { sha: HEAD_SHA, repo: { full_name: OWNER_REPO, fork: false } } },
        ],
      ]),
  });
  assert.deepEqual(wfrRun.prNumbers, [418]);
  assert.equal(wfrRun.headShaByPr[418], HEAD_SHA.toLowerCase());

  const unrelatedIndirectRun = resolveCandidatePrNumbers({
    ownerRepo: OWNER_REPO,
    eventName: "workflow_run",
    eventPayload: {
      workflow_run: {
        name: "Unrelated Indirect Workflow",
        conclusion: "success",
        event: "pull_request_target",
        head_sha: BASE_SHA,
        head_branch: "main",
        head_repository: { full_name: OWNER_REPO },
        pull_requests: [{ number: 499, head: { sha: HEAD_SHA } }],
      },
    },
    execGh: () => {
      throw new Error("unrelated indirect workflow must not scan open PRs");
    },
  });
  assert.deepEqual(unrelatedIndirectRun.prNumbers, []);
});

test("evaluateAndMaybeMergePr squash-merges eligible PR with --match-head-commit and retries lazy mergeable=null", () => {
  const { execGh, calls } = createMockGh({
    prResponses: [
      makePr({ mergeable: null, mergeable_state: "unknown" }),
      makePr({ mergeable: true, mergeable_state: "clean" }),
    ],
    comments: [makeDeepseekComment(HEAD_SHA, { verdict: "WARN", warnings: 1, blockers: 0 })],
  });

  const res = evaluateAndMaybeMergePr(ROOT, {
    ownerRepo: OWNER_REPO,
    prNumber: 201,
    expectedHeadSha: HEAD_SHA,
    execGh,
    sleep: () => {},
  });

  assert.equal(res.action, "merged");
  assert.equal(res.merged, true);
  assert.equal(res.mergeMethod, "squash");
  const mergeCall = calls.find((c) => c[0] === "pr" && c[1] === "merge");
  assert.deepEqual(mergeCall, [
    "pr",
    "merge",
    "201",
    "--squash",
    "--match-head-commit",
    HEAD_SHA,
    "--repo",
    OWNER_REPO,
  ]);
  assert.equal(mergeCall.includes("--admin"), false);
  assert.equal(mergeCall.includes("--rebase"), false);
});

test("evaluateAndMaybeMergePr skips cleanly on draft, fork, conflict, pending Verify, failing DeepSeek, protected paths, and merge error", () => {
  const cases = [
    {
      label: "draft PR",
      mock: { prResponses: makePr({ draft: true }) },
      expectedStage: "pr-state",
    },
    {
      label: "fork PR",
      mock: { prResponses: makePr({ head: { sha: HEAD_SHA, ref: "feat/x", repo: { full_name: "other/repo", fork: true } } }) },
      expectedStage: "pr-fork",
    },
    {
      label: "conflicting PR",
      mock: { prResponses: makePr({ mergeable: false, mergeable_state: "dirty" }) },
      expectedStage: "pr-conflict",
    },
    {
      label: "behind main PR",
      mock: { prResponses: makePr({ mergeable: true, mergeable_state: "behind" }) },
      expectedStage: "pr-behind",
    },
    {
      label: "stale workflow_run head_sha",
      mock: { prResponses: makePr() },
      extraOpts: { expectedHeadSha: "d".repeat(40) },
      expectedStage: "stale-event",
    },
    {
      label: "incomplete Verify jobs (2/3)",
      mock: { checkRuns: makeAllGreenCheckRuns().filter((r) => r.name !== REQUIRED_VERIFY_CHECKS[2]) },
      expectedStage: "verify-ci",
    },
    {
      label: "DeepSeek blockers > 0",
      mock: { comments: [makeDeepseekComment(HEAD_SHA, { blockers: 1 })] },
      expectedStage: "deepseek-review",
    },
    {
      label: "DeepSeek truncatedBytes > 0",
      mock: { comments: [makeDeepseekComment(HEAD_SHA, { truncatedBytes: 128 })] },
      expectedStage: "deepseek-review",
    },
    {
      label: "DeepSeek spoofed non-bot comment",
      mock: { comments: [makeDeepseekComment(HEAD_SHA, { user: { login: "evil-user", type: "User" } })] },
      expectedStage: "deepseek-review",
    },
    {
      label: "DeepSeek commit mismatch",
      mock: { comments: [makeDeepseekComment(HEAD_SHA, { commit: "1234567" })] },
      expectedStage: "deepseek-review",
    },
    {
      label: "gh pr merge error does not force merge",
      mock: { mergeError: new Error("Head branch was modified") },
      expectedStage: "merge-exec",
    },
  ];

  for (const tc of cases) {
    const { execGh, calls } = createMockGh(tc.mock);
    const res = evaluateAndMaybeMergePr(ROOT, {
      ownerRepo: OWNER_REPO,
      prNumber: 201,
      execGh,
      sleep: () => {},
      ...tc.extraOpts,
    });
    assert.equal(res.action, "skip", `Case "${tc.label}" should skip, got ${JSON.stringify(res)}`);
    assert.equal(res.merged, false);
    assert.equal(res.stage, tc.expectedStage, `Case "${tc.label}" stage mismatch`);
    if (tc.expectedStage !== "merge-exec") {
      assert.equal(
        calls.some((c) => c[0] === "pr" && c[1] === "merge"),
        false,
        `Case "${tc.label}" must not call gh pr merge`,
      );
    }
  }
});

test("evaluateAndMaybeMergePr enforces Stitch identity, auto-closes violations, preserves stitch/pr-assets, yields to primary PRs, and FIFO-syncs behind PRs via sync token", () => {
  // Non-Stitch PR is skipped cleanly
  const nonStitchMock = createMockGh({
    prResponses: makePr({ user: { login: "ookiisparrow", type: "User" }, head: { sha: HEAD_SHA, ref: "feat/mainline", repo: { full_name: OWNER_REPO, fork: false } } }),
  });
  const nonStitchRes = evaluateAndMaybeMergePr(ROOT, { ownerRepo: OWNER_REPO, prNumber: 201, execGh: nonStitchMock.execGh, sleep: () => {} });
  assert.equal(nonStitchRes.action, "skip");
  assert.equal(nonStitchRes.stage, "not-stitch-pr");

  // Out-of-bounds Stitch PR is closed and its stitch/* branch deleted even when CI failed
  const badMock = createMockGh({
    files: [{ filename: "packages/cloud/src/services/buyerMall.ts", status: "modified", additions: 2, deletions: 2, patch: "+// touch" }],
  });
  const badRes = evaluateAndMaybeMergePr(ROOT, { ownerRepo: OWNER_REPO, prNumber: 178, execGh: badMock.execGh, sleep: () => {} });
  assert.equal(badRes.action, "closed-violation");
  assert.equal(badRes.stage, "territory-violation");
  assert.equal(badRes.deletedBranch, true);
  assert.ok(badMock.calls.some((c) => c[0] === "api" && c[1] === "-X" && c[2] === "PATCH" && c[3].includes("/pulls/178")));
  assert.ok(badMock.calls.some((c) => c[0] === "api" && c[1] === "-X" && c[2] === "DELETE" && c[3].includes("stitch%2Fpolish-table")));

  // Preserved branch stitch/pr-assets is never deleted
  const assetDel = deleteRemoteStitchBranch({
    execGh: () => {
      throw new Error("must not delete stitch/pr-assets");
    },
    ownerRepo: OWNER_REPO,
    headRef: "stitch/pr-assets",
    config: { stitchBranchPrefix: "stitch/", preservedStitchBranches: ["stitch/pr-assets"] },
  });
  assert.equal(assetDel.deleted, false);

  // Yield to active primary PR
  const yieldMock = createMockGh();
  const yieldRes = evaluateAndMaybeMergePr(ROOT, {
    ownerRepo: OWNER_REPO,
    prNumber: 201,
    openPrimaryPrs: [{ number: 305 }],
    execGh: yieldMock.execGh,
    sleep: () => {},
  });
  assert.equal(yieldRes.action, "skip");
  assert.equal(yieldRes.stage, "yield-to-primary");

  // Single-head FIFO sync uses execSyncGh only when no primary PR is open
  const syncCalls = [];
  const baseCalls = [];
  const syncRes = maybeSyncOldestBehindStitchPr({
    ownerRepo: OWNER_REPO,
    behindCandidates: [
      { prNumber: 209, headSha: HEAD_SHA, headRef: "stitch/b" },
      { prNumber: 204, headSha: BASE_SHA, headRef: "stitch/a" },
    ],
    openPrimaryPrs: [],
    execGh: (args) => {
      baseCalls.push(args);
      if (args[args.length - 1].includes("/comments")) return JSON.stringify([[]]);
      return "{}";
    },
    execSyncGh: (args) => {
      syncCalls.push(args);
      return "{}";
    },
  });
  assert.equal(syncRes.synced, true);
  assert.equal(syncRes.prNumber, 204);
  assert.equal(syncCalls.length, 1);
  assert.ok(syncCalls[0][3].includes("/pulls/204/update-branch"));
  assert.ok(baseCalls.some((c) => c[1] === "-X" && c[2] === "POST"));

  // Conflict timer ignores spoofed non-bot markers, records first conflict marker, and closes after 24h
  const nowMs = Date.parse("2026-12-30T00:00:00.000Z");
  const firstConflictMock = createMockGh({
    prResponses: makePr({ mergeable: false, mergeable_state: "dirty", updated_at: "2026-12-20T00:00:00.000Z" }),
    comments: [
      { id: 901, user: { login: "evil-user", type: "User" }, body: `<!-- wxtz-stitch-conflict:sha=${HEAD_SHA}:ts=2026-12-20T00:00:00.000Z -->` },
    ],
  });
  const firstConflictRes = evaluateAndMaybeMergePr(ROOT, {
    ownerRepo: OWNER_REPO,
    prNumber: 201,
    nowMs,
    execGh: firstConflictMock.execGh,
    sleep: () => {},
  });
  assert.equal(firstConflictRes.action, "skip");
  assert.equal(firstConflictRes.stage, "pr-conflict");
  assert.ok(firstConflictMock.calls.some((c) => c[1] === "-X" && c[2] === "POST" && String(c[5]).includes(`sha=${HEAD_SHA}`)));

  const staleConflictMock = createMockGh({
    prResponses: makePr({ mergeable: false, mergeable_state: "dirty" }),
    comments: [
      { id: 902, user: { login: "github-actions[bot]", type: "Bot" }, body: `<!-- wxtz-stitch-conflict:sha=${HEAD_SHA}:ts=2026-12-28T23:00:00.000Z -->` },
    ],
  });
  const staleConflictRes = evaluateAndMaybeMergePr(ROOT, {
    ownerRepo: OWNER_REPO,
    prNumber: 201,
    nowMs,
    execGh: staleConflictMock.execGh,
    sleep: () => {},
  });
  assert.equal(staleConflictRes.action, "closed-stale-conflict");
  assert.equal(staleConflictRes.deletedBranch, true);
});

test("BP13-03 hardening: yield-to-primary fails closed on API error, non-Stitch actor on stitch/* is never closed/deleted, and Stitch rejects PASS_WITH_ARBITRATION", async () => {
  const ciMod = await import(pathToFileURL(path.join(ROOT, "scripts/ci-ai-review.mjs")).href);
  const gateMod = await import(pathToFileURL(path.join(ROOT, "scripts/ai-review-gate.mjs")).href);

  const failedYield = queryOpenPrimaryPrs({
    ownerRepo: OWNER_REPO,
    defaultBranch: "main",
    execGh: () => {
      throw new Error("HTTP 502 Bad Gateway");
    },
  });
  assert.equal(failedYield.ok, false);
  assert.equal(failedYield.openPrimaryPrs, null);

  const yieldFailMock = createMockGh();
  const blockedOnYieldError = evaluateAndMaybeMergePr(ROOT, {
    ownerRepo: OWNER_REPO,
    prNumber: 201,
    openPrimaryPrs: failedYield.openPrimaryPrs,
    execGh: yieldFailMock.execGh,
    sleep: () => {},
  });
  assert.equal(blockedOnYieldError.ok, false);
  assert.equal(blockedOnYieldError.merged, false);
  assert.equal(blockedOnYieldError.stage, "yield-to-primary");
  assert.equal(yieldFailMock.calls.some((c) => c[0] === "pr" && c[1] === "merge"), false);

  const syncBlockedOnYieldError = maybeSyncOldestBehindStitchPr({
    ownerRepo: OWNER_REPO,
    behindCandidates: [{ prNumber: 204, headSha: HEAD_SHA, headRef: "stitch/a" }],
    openPrimaryPrs: failedYield.openPrimaryPrs,
    execGh: () => "{}",
    execSyncGh: () => {
      throw new Error("must not sync when yield query failed");
    },
  });
  assert.equal(syncBlockedOnYieldError.ok, false);
  assert.equal(syncBlockedOnYieldError.synced, false);

  for (const branch of ["stitch/human-experiment", "stitch/pr-assets"]) {
    const humanStitchMock = createMockGh({
      prResponses: makePr({
        user: { login: "ookiisparrow", type: "User" },
        head: { sha: HEAD_SHA, ref: branch, repo: { full_name: OWNER_REPO, fork: false } },
      }),
    });
    const humanRes = evaluateAndMaybeMergePr(ROOT, {
      ownerRepo: OWNER_REPO,
      prNumber: 255,
      execGh: humanStitchMock.execGh,
      sleep: () => {},
    });
    assert.equal(humanRes.action, "skip");
    assert.equal(humanRes.stage, "stitch-identity");
    assert.equal(humanRes.merged, false);
    assert.equal(humanRes.deletedBranch, false);
    assert.equal(
      humanStitchMock.calls.some((c) => c[0] === "api" && c[1] === "-X" && (c[2] === "PATCH" || c[2] === "DELETE")),
      false,
      `Human PR on ${branch} must NEVER be auto-closed or have its branch deleted`,
    );

    const humanDryRes = evaluateAndMaybeMergePr(ROOT, {
      ownerRepo: OWNER_REPO,
      prNumber: 255,
      dryRun: true,
      execGh: humanStitchMock.execGh,
      sleep: () => {},
    });
    assert.equal(humanDryRes.action, "skip");
  }

  const gated = gateMod.applyAiReviewGate([
    {
      scope: "introduced",
      severity: "blocker",
      file: "packages/admin/src/views/demo.js",
      line: 1,
      category: "correctness",
      title: "Blocker on stitch PR",
      detail: "Detail.",
      suggestion: "Fix.",
    },
  ]);
  const fid = gated.findings[0].findingId;
  const ownerComment = {
    id: 700,
    user: { login: "ookiisparrow", type: "User" },
    author_association: "OWNER",
    body: `/wxtz-arbitrate head_sha=${HEAD_SHA} finding_id=${fid} verdict=false_positive evidence_type=code_ref evidence_ref=packages/admin/src/styles.css:1 reason="Even a valid owner comment cannot auto-merge a Stitch Bot PR via PASS_WITH_ARBITRATION."`,
  };
  const arbEval = ciMod.evaluateOwnerArbitrationComments([ownerComment], {
    headSha: HEAD_SHA,
    verifyBlobInCommit: () => true,
  });
  const arbVerdict = ciMod.applyOwnerArbitrationsToVerdict(
    {
      kind: "reviewed",
      ok: false,
      exitCode: 1,
      status: "block",
      summary: "blocked",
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
    },
    arbEval,
  );
  const arbBotComment = {
    id: 701,
    user: { login: "github-actions[bot]", type: "Bot" },
    body: ciMod.formatPrReviewComment(arbVerdict, { model: "deepseek-reasoner", headSha: HEAD_SHA }),
  };
  const stitchArbMock = createMockGh({
    comments: [ownerComment, arbBotComment],
  });
  const stitchArbRes = evaluateAndMaybeMergePr(ROOT, {
    ownerRepo: OWNER_REPO,
    prNumber: 201,
    expectedHeadSha: HEAD_SHA,
    execGh: stitchArbMock.execGh,
    sleep: () => {},
  });
  assert.equal(stitchArbRes.action, "skip");
  assert.equal(stitchArbRes.merged, false);
  assert.equal(stitchArbRes.stage, "deepseek-review");
  assert.match(stitchArbRes.reason, /PASS_WITH_ARBITRATION/);
  assert.equal(stitchArbMock.calls.some((c) => c[0] === "pr" && c[1] === "merge"), false);
});

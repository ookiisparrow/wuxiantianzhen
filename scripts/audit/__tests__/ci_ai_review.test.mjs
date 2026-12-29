import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const AI_REVIEW_SCRIPT = path.join(ROOT, "scripts/ai-review.mjs");
const CI_REVIEW_SCRIPT = path.join(ROOT, "scripts/ci-ai-review.mjs");
const WORKFLOW_FILE = path.join(ROOT, ".github/workflows/ai-review.yml");

async function loadCiReview() {
  return import(pathToFileURL(CI_REVIEW_SCRIPT).href);
}

function makeFinding(overrides = {}) {
  return {
    scope: "introduced",
    severity: "blocker",
    file: "packages/cloud/src/services/ledger.ts",
    line: 12,
    category: "correctness",
    title: "Sample issue",
    detail: "Trigger path.",
    suggestion: "Minimal fix.",
    ...overrides,
  };
}

function makeDiffContext(chunkCount = 1) {
  const chunks = Array.from({ length: chunkCount }, (_, i) => ({
    index: i + 1,
    total: chunkCount,
    packageKey: `pkg-${i + 1}`,
    files: ["changed.ts"],
    filesSummary: "M\tchanged.ts",
    diffText: `+export const v${i} = ${i};`,
    bytes: 20,
    partIndex: 1,
    partCount: 1,
  }));
  return {
    hasChanges: true,
    scopeLabel: "base (main...HEAD)",
    filesSummary: "M\tchanged.ts",
    diffText: chunks[0].diffText,
    truncated: false,
    truncatedBytes: 0,
    totalBytes: chunkCount * 20,
    chunkCount,
    chunks,
  };
}

test("extractJsonFromModelContent handles raw JSON, fenced JSON, blanks, invalid JSON, and invalid scope", async () => {
  const mod = await loadCiReview();
  const payload = { summary: "ok", findings: [makeFinding({ scope: "preexisting" })] };

  const rawOk = mod.extractJsonFromModelContent(JSON.stringify(payload));
  assert.equal(rawOk.ok, true);
  assert.equal(rawOk.findings.length, 1);

  const fencedOk = mod.extractJsonFromModelContent(`\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``);
  assert.equal(fencedOk.ok, true);
  assert.equal(fencedOk.summary, "ok");

  assert.equal(mod.extractJsonFromModelContent("   ").ok, false);
  assert.equal(mod.extractJsonFromModelContent("{broken").ok, false);

  const noScope = makeFinding();
  delete noScope.scope;
  const badScopeRes = mod.extractJsonFromModelContent(JSON.stringify({ summary: "x", findings: [noScope] }));
  assert.equal(badScopeRes.ok, false);
  assert.match(badScopeRes.error, /scope invalid/i);
});

test("runCiAiReview handles reasoner responses, applies scope gate, tags outside-diff files, and caps chunks", async () => {
  const mod = await loadCiReview();
  const fakeKey = "sk-test-secret-value-123456";
  const receivedBodies = [];

  const verdict = await mod.runCiAiReview(makeDiffContext(3), {
    apiKey: fakeKey,
    apiBase: "https://api.deepseek.com/v1",
    model: "deepseek-reasoner",
    maxChunks: 2,
    async fetchImpl(_url, init) {
      receivedBodies.push(JSON.parse(init.body));
      const idx = receivedBodies.length;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                reasoning_content: "internal reasoning trace",
                content: JSON.stringify({
                  summary: `chunk-${idx}`,
                  findings:
                    idx === 1
                      ? [
                          makeFinding({ scope: "preexisting", severity: "blocker", file: "changed.ts", title: "Old debt" }),
                          makeFinding({ scope: "introduced", severity: "blocker", file: "caller.ts", title: "Broken caller" }),
                        ]
                      : [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  assert.equal(receivedBodies.length, 2);
  assert.equal("temperature" in receivedBodies[0], false);
  assert.equal(verdict.kind, "reviewed");
  assert.equal(verdict.status, "block");
  assert.equal(verdict.blockers.length, 1);
  assert.equal(verdict.warnings.length, 1);
  assert.equal(verdict.meta.downgradedCount, 1);
  assert.equal(verdict.meta.outsideDiffFileCount, 1);
  assert.equal(verdict.meta.cappedChunkCount, 1);
  assert.equal(verdict.meta.reviewedChunkCount, 2);
  assert.equal(verdict.findings[0].downgradeReason, "preexisting_scope");
  assert.equal(verdict.findings[1].outsideDiffFile, true);

  const comment = mod.formatPrReviewComment(verdict, { headSha: "abcdef1234567" });
  assert.match(comment, /<!-- wxtz-ci-ai-review -->/);
  assert.match(comment, /downgraded from BLOCKER: preexisting_scope/);
  assert.match(comment, /\[outside-diff-file\]/);
  assert.match(comment, /1 chunk\(s\) exceeded/);
  assert.match(comment, /id\tfile\tseverity\tdecision\treviewer_model\tevidence/);
  assert.doesNotMatch(comment, new RegExp(fakeKey));
});

test("invokeOpenAiCompatibleChunk retries once on empty/invalid JSON and falls back when response_format is unsupported", async () => {
  const mod = await loadCiReview();
  const calls = [];
  const retryRes = await mod.invokeOpenAiCompatibleChunk({
    apiBase: "https://api.example.com/v1",
    apiKey: "sk-retry-key-99999",
    model: "deepseek-chat",
    maxTokens: 1024,
    timeoutMs: 5000,
    messages: mod.buildApiMessages(makeDiffContext(1)),
    async fetchImpl(_url, init) {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (calls.length === 1) {
        return new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: "fixed", findings: [] }) } }] }),
        { status: 200 },
      );
    },
  });
  assert.equal(retryRes.ok, true);
  assert.equal(calls.length, 2);

  const rfCalls = [];
  const rfRes = await mod.invokeOpenAiCompatibleChunk({
    apiBase: "https://api.example.com/v1",
    apiKey: "sk-rf-key-88888",
    model: "custom-model",
    maxTokens: 1024,
    timeoutMs: 5000,
    messages: mod.buildApiMessages(makeDiffContext(1)),
    async fetchImpl(_url, init) {
      const body = JSON.parse(init.body);
      rfCalls.push(body);
      if (rfCalls.length === 1) {
        return new Response("response_format json_object is not supported", { status: 400 });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: "fallback ok", findings: [] }) } }] }),
        { status: 200 },
      );
    },
  });
  assert.equal(rfRes.ok, true);
  assert.equal(rfCalls.length, 2);
  assert.equal("response_format" in rfCalls[0], true);
  assert.equal("response_format" in rfCalls[1], false);
});

test("runCiAiReview fails closed on API error and redacts secrets from errors and comments", async () => {
  const mod = await loadCiReview();
  const secretKey = "sk-top-secret-never-leak-777";
  const errVerdict = await mod.runCiAiReview(makeDiffContext(1), {
    apiKey: secretKey,
    apiBase: "https://api.deepseek.com/v1",
    model: "deepseek-reasoner",
    async fetchImpl() {
      return new Response(`Unauthorized with Bearer ${secretKey} and raw ${secretKey}`, { status: 401 });
    },
  });
  assert.equal(errVerdict.kind, "runner_error");
  assert.equal(errVerdict.exitCode, 2);
  assert.equal(errVerdict.reason.includes(secretKey), false);
  const comment = mod.formatPrReviewComment(errVerdict);
  assert.equal(comment.includes(secretKey), false);
  assert.match(comment, /<!-- wxtz-ci-ai-review -->/);
});

test("ai-review.yml enforces trusted parallel workflow_run (Verify requested) + OWNER issue_comment isolation without checking out PR code", async () => {
  const yaml = fs.readFileSync(WORKFLOW_FILE, "utf8");
  for (const pattern of [
    /^\s*workflow_run:/m,
    /^\s*issue_comment:/m,
    /-\s*Verify\b/,
    /-\s*requested\b/,
    /github\.event_name\s*==\s*'workflow_run'\s*&&\s*github\.event\.workflow_run\.event\s*==\s*'pull_request'\s*&&\s*github\.event\.workflow_run\.head_repository\.full_name\s*==\s*github\.repository/,
    /github\.event_name\s*==\s*'issue_comment'\s*&&\s*github\.event\.issue\.pull_request\s*&&\s*github\.event\.comment\.author_association\s*==\s*'OWNER'\s*&&\s*contains\(github\.event\.comment\.body,\s*'\/wxtz-arbitrate'\)/,
    /group:\s*ai-review-\$\{\{\s*github\.event_name\s*\}\}-\$\{\{\s*github\.event\.workflow_run\.head_branch\s*\|\|\s*github\.event\.issue\.number\s*\|\|\s*github\.event\.pull_request\.number\s*\|\|\s*github\.run_id\s*\}\}/,
    /cancel-in-progress:\s*\$\{\{\s*github\.event_name\s*!=\s*'issue_comment'\s*\}\}/,
    /contents:\s*read/,
    /pull-requests:\s*write/,
    /checks:\s*write/,
    /ref:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/,
    /persist-credentials:\s*false/,
    /fetch-depth:\s*0/,
    /git fetch --no-tags origin "\$PR_BASE_SHA" "\$PR_HEAD_SHA"/,
    /node scripts\/check-stitch-territory\.mjs --author "\$PR_AUTHOR" --head-ref "\$PR_HEAD_REF" --title "\$PR_TITLE" --base "\$PR_BASE_SHA" --head "\$PR_HEAD_SHA"/,
    /github\.rest\.checks\.create/,
    /github\.rest\.checks\.update/,
    /DEEPSEEK_API_KEY/,
    /timeout-minutes:\s*20/,
    /AI_REVIEW_API_MAX_TOKENS:\s*\$\{\{\s*vars\.AI_REVIEW_API_MAX_TOKENS\s*\}\}/,
    /AI_REVIEW_API_MAX_CHUNKS:\s*\$\{\{\s*vars\.AI_REVIEW_API_MAX_CHUNKS\s*\}\}/,
    /AI_REVIEW_API_CONCURRENCY:\s*\$\{\{\s*vars\.AI_REVIEW_API_CONCURRENCY\s*\}\}/,
    /--base "\$PR_BASE_SHA" --head "\$PR_HEAD_SHA" --comments-in "\$COMMENTS_PATH" --comment-out "\$COMMENT_PATH"/,
    /--arbitrate-only --head "\$PR_HEAD_SHA" --expected-state-sha256 "\$EXPECTED_STATE_SHA256" --comments-in "\$COMMENTS_PATH" --comment-out "\$COMMENT_PATH"/,
    /skip=true/,
    /<!-- wxtz-ci-ai-review -->/,
  ]) {
    assert.match(yaml, pattern);
  }
  assert.doesNotMatch(yaml, /^\s*pull_request:\s*$/m);
  assert.doesNotMatch(yaml, /^\s*pull_request_target:\s*$/m);
  assert.doesNotMatch(yaml, /continue-on-error:\s*true/);
  assert.doesNotMatch(yaml, /\bpnpm\s+install\b|\bnpm\s+(?:ci|install)\b/);
  assert.doesNotMatch(yaml, /echo\s+.*\$(\{)?(DEEPSEEK|AI_REVIEW)_API_KEY\b/);
  assert.doesNotMatch(yaml, /printenv\s+.*API_KEY/);
  const arbIdx = yaml.indexOf("- name: Evaluate Owner arbitration");
  assert.ok(arbIdx >= 0, "Expected Evaluate Owner arbitration step in ai-review.yml");
  const postIdx = yaml.indexOf("- name: Post or update PR comment", arbIdx);
  assert.ok(postIdx > arbIdx, "Expected Post or update PR comment step after arbitration step");
  assert.doesNotMatch(yaml.slice(arbIdx, postIdx), /DEEPSEEK_API_KEY|AI_REVIEW_API_KEY/);

  const startStepIdx = yaml.indexOf("id: start-check");
  const nextStepIdx = yaml.indexOf("- name: Checkout trusted default branch", startStepIdx);
  const startStepBlock = yaml.slice(startStepIdx, nextStepIdx);
  const scriptMarker = "script: |\n";
  const scriptStart = startStepBlock.indexOf(scriptMarker);
  assert.ok(scriptStart >= 0, "Expected start-check script block in ai-review.yml");
  const scriptBody = startStepBlock
    .slice(scriptStart + scriptMarker.length)
    .split("\n")
    .map((line) => (line.startsWith("            ") ? line.slice(12) : line))
    .join("\n");
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const runStartCheck = new AsyncFunction("github", "context", "core", "require", scriptBody);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-start-check-"));
  const prevCommentsPath = process.env.COMMENTS_PATH;
  try {
    const commentsOut = path.join(tmpDir, "comments.json");
    process.env.COMMENTS_PATH = commentsOut;

    const invokeStartCheck = async ({
      eventName,
      payload,
      getPr,
      listPrs = [],
      comments = [],
      existingChecks = [],
    }) => {
      const outputs = {};
      const createdChecks = [];
      const updatedChecks = [];
      const github = {
        paginate: async () => comments,
        rest: {
          pulls: {
            get: async ({ pull_number }) => {
              if (typeof getPr === "function") return { data: getPr(pull_number) };
              if (!getPr) throw new Error("not found");
              return { data: getPr };
            },
            list: async () => ({ data: listPrs }),
          },
          issues: { listComments: {} },
          checks: {
            listForRef: async () => ({ data: { check_runs: existingChecks } }),
            create: async (params) => {
              createdChecks.push(params);
              return { data: { id: 98765 } };
            },
            update: async (params) => {
              updatedChecks.push(params);
              return { data: { id: params.check_run_id } };
            },
          },
        },
      };
      const context = {
        repo: { owner: "ookiisparrow", repo: "wuxiantianzhen" },
        eventName,
        serverUrl: "https://github.com",
        runId: 777,
        payload,
      };
      const core = {
        info: () => {},
        setOutput: (k, v) => {
          outputs[k] = v;
        },
      };
      await runStartCheck(github, context, core, (modName) => {
        if (modName === "node:fs") return fs;
        throw new Error(`Unexpected require: ${modName}`);
      });
      return { outputs, createdChecks, updatedChecks };
    };

    const samplePr = (overrides = {}) => ({
      number: 251,
      state: "open",
      draft: true,
      title: "feat(ci): draft allowed\non workflow_run",
      user: { login: "ookiisparrow" },
      base: { sha: "b".repeat(40) },
      head: {
        sha: "a".repeat(40),
        ref: "feat/bp13-03",
        repo: { fork: false, full_name: "ookiisparrow/wuxiantianzhen" },
      },
      ...overrides,
    });

    const draftOk = await invokeStartCheck({
      eventName: "workflow_run",
      payload: { workflow_run: { head_sha: "a".repeat(40), head_branch: "feat/bp13-03", pull_requests: [{ number: 251 }] } },
      getPr: samplePr({ draft: true }),
      comments: [{ id: 1, body: "hi" }],
    });
    assert.equal(draftOk.outputs.skip_no_pr, "false");
    assert.equal(draftOk.outputs.pr_number, "251");
    assert.equal(draftOk.outputs.pr_head_sha, "a".repeat(40));
    assert.equal(draftOk.outputs.pr_title, "feat(ci): draft allowed on workflow_run");
    assert.equal(draftOk.outputs.check_run_id, "98765");
    assert.equal(draftOk.createdChecks.length, 1);
    assert.equal(draftOk.createdChecks[0].head_sha, "a".repeat(40));
    assert.equal(JSON.parse(fs.readFileSync(commentsOut, "utf8")).length, 1);

    const fallbackOk = await invokeStartCheck({
      eventName: "workflow_run",
      payload: { workflow_run: { head_sha: "c".repeat(40), head_branch: "feat/fallback", pull_requests: [] } },
      getPr: null,
      listPrs: [
        samplePr({ number: 260, head: { sha: "d".repeat(40), ref: "feat/fallback", repo: { fork: false, full_name: "ookiisparrow/wuxiantianzhen" } } }),
        samplePr({ number: 261, head: { sha: "c".repeat(40), ref: "feat/fallback", repo: { fork: false, full_name: "ookiisparrow/wuxiantianzhen" } } }),
      ],
    });
    assert.equal(fallbackOk.outputs.skip_no_pr, "false");
    assert.equal(fallbackOk.outputs.pr_number, "261");
    assert.equal(fallbackOk.outputs.pr_head_sha, "c".repeat(40));

    const forkSkip = await invokeStartCheck({
      eventName: "workflow_run",
      payload: { workflow_run: { head_sha: "a".repeat(40), head_branch: "feat/fork", pull_requests: [{ number: 270 }] } },
      getPr: samplePr({
        number: 270,
        head: { sha: "a".repeat(40), ref: "feat/fork", repo: { fork: true, full_name: "attacker/wuxiantianzhen" } },
      }),
    });
    assert.equal(forkSkip.outputs.skip_no_pr, "true");
    assert.equal(forkSkip.createdChecks.length, 0);

    const closedSkip = await invokeStartCheck({
      eventName: "issue_comment",
      payload: {
        issue: { number: 271 },
        comment: { body: `/wxtz-arbitrate head_sha=${"a".repeat(40)} finding_id=F-12345678` },
      },
      getPr: samplePr({ number: 271, state: "closed" }),
    });
    assert.equal(closedSkip.outputs.skip_no_pr, "true");
    assert.equal(closedSkip.createdChecks.length, 0);
    assert.equal(closedSkip.updatedChecks.length, 0);

    const proseMentionSkip = await invokeStartCheck({
      eventName: "issue_comment",
      payload: {
        issue: { number: 272 },
        comment: { body: "Discussion note: see `/wxtz-arbitrate` docs\n```\n/wxtz-arbitrate head_sha=...\n```" },
      },
      getPr: samplePr({ number: 272, draft: false }),
    });
    assert.equal(proseMentionSkip.outputs.skip_no_pr, "true");
    assert.equal(proseMentionSkip.createdChecks.length, 0);
    assert.equal(proseMentionSkip.updatedChecks.length, 0);

    const staleCommentOnGreenSkip = await invokeStartCheck({
      eventName: "issue_comment",
      payload: {
        issue: { number: 272 },
        comment: { body: `/wxtz-arbitrate head_sha=${"e".repeat(40)} finding_id=F-12345678` },
      },
      getPr: samplePr({ number: 272, draft: false }),
      existingChecks: [
        {
          id: 54321,
          conclusion: "success",
          app: { slug: "github-actions" },
          external_id: `wxtz-ai-review-state:${"f".repeat(64)}`,
        },
      ],
    });
    assert.equal(staleCommentOnGreenSkip.outputs.skip_no_pr, "true");
    assert.equal(staleCommentOnGreenSkip.updatedChecks.length, 0);

    const issueCommentOk = await invokeStartCheck({
      eventName: "issue_comment",
      payload: {
        issue: { number: 272 },
        comment: { body: `/wxtz-arbitrate head_sha=${"a".repeat(40)} finding_id=F-12345678` },
      },
      getPr: samplePr({ number: 272, draft: false }),
      existingChecks: [
        {
          id: 54321,
          conclusion: "failure",
          app: { slug: "github-actions" },
          external_id: `wxtz-ai-review-state:${"f".repeat(64)}`,
        },
      ],
    });
    assert.equal(issueCommentOk.outputs.skip_no_pr, "false");
    assert.equal(issueCommentOk.outputs.pr_number, "272");
    assert.equal(issueCommentOk.outputs.check_run_id, "54321");
    assert.equal(issueCommentOk.outputs.prior_conclusion, "failure");
    assert.equal(issueCommentOk.outputs.expected_state_sha256, "f".repeat(64));
    assert.equal(issueCommentOk.createdChecks.length, 0);
    assert.equal(issueCommentOk.updatedChecks.length, 0);
  } finally {
    if (prevCommentsPath === undefined) delete process.env.COMMENTS_PATH;
    else process.env.COMMENTS_PATH = prevCommentsPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("DEFAULT_MAX_CHUNKS is 32, parseCiReviewArgs honors AI_REVIEW_API_MAX_CHUNKS and --head, and collectDiffContext diffs commits without dirty tree", async () => {
  const mod = await loadCiReview();
  const aiMod = await import(pathToFileURL(AI_REVIEW_SCRIPT).href);
  assert.equal(mod.DEFAULT_MAX_CHUNKS, 32);
  assert.equal(mod.parseCiReviewArgs([], {}).maxChunks, 32);
  assert.equal(mod.parseCiReviewArgs([], { AI_REVIEW_API_MAX_CHUNKS: "48" }).maxChunks, 48);
  assert.equal(mod.parseCiReviewArgs(["--max-chunks", "20"], { AI_REVIEW_API_MAX_CHUNKS: "48" }).maxChunks, 20);
  assert.equal(mod.parseCiReviewArgs(["--base", "abc", "--head", "def"], {}).head, "def");
  assert.equal(mod.parseCiReviewArgs(["--base=abc", "--head=def"], {}).head, "def");
  for (const bad of [["--head", "-bad"], ["--head="], ["--head=-bad"]]) {
    assert.throws(() => mod.parseCiReviewArgs(bad, {}), /invalid value for --head/i);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ci-head-diff-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(dir, "tracked.txt"), "base\n", "utf8");
    git("add", ".");
    git("commit", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");
    git("checkout", "-b", "pr-branch");
    fs.writeFileSync(path.join(dir, "pr-only.txt"), "from-pr\n", "utf8");
    git("add", ".");
    git("commit", "-m", "pr commit");
    const prHeadSha = git("rev-parse", "HEAD");
    git("checkout", "main");
    fs.writeFileSync(path.join(dir, "tracked.txt"), "main-later-and-dirty\n", "utf8");
    fs.writeFileSync(path.join(dir, "untracked-main.txt"), "noise\n", "utf8");

    const ctx = aiMod.collectDiffContext(dir, { base: baseSha, head: prHeadSha });
    assert.equal(ctx.scopeLabel, `base (${baseSha}...${prHeadSha})`);
    assert.equal(ctx.filesSummary, "A\tpr-only.txt");
    assert.match(ctx.diffText, /\+from-pr/);
    assert.doesNotMatch(ctx.diffText, /main-later-and-dirty|noise/);
    assert.throws(() => aiMod.collectDiffContext(dir, { head: prHeadSha }), /without --base/i);
    assert.throws(() => aiMod.collectDiffContext(dir, { cached: true, head: prHeadSha }), /cached/i);
    assert.throws(() => aiMod.collectDiffContext(dir, { base: baseSha, head: "--output=/tmp/x" }), /Invalid --head/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseCiReviewArgs and runCiAiReview pick model-aware max_tokens defaults and honor explicit overrides", async () => {
  const mod = await loadCiReview();
  assert.equal(mod.parseCiReviewArgs([], {}).maxTokens, 16384);
  assert.equal(mod.parseCiReviewArgs(["--model", "deepseek-chat"], {}).maxTokens, 4096);
  assert.equal(mod.parseCiReviewArgs([], { AI_REVIEW_API_MODEL: "deepseek-chat" }).maxTokens, 4096);
  assert.equal(mod.parseCiReviewArgs(["--max-tokens", "8192"], {}).maxTokens, 8192);
  assert.equal(mod.parseCiReviewArgs([], { AI_REVIEW_API_MAX_TOKENS: "24576" }).maxTokens, 24576);

  const bodies = [];
  const verdict = await mod.runCiAiReview(makeDiffContext(1), {
    apiKey: "sk-default-tok-12345",
    apiBase: "https://api.deepseek.com/v1",
    model: "deepseek-reasoner",
    async fetchImpl(_url, init) {
      bodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ summary: "ok", findings: [] }) } }] }),
        { status: 200 },
      );
    },
  });
  assert.equal(verdict.kind, "reviewed");
  assert.equal(bodies[0].max_tokens, 16384);
});

test("invokeOpenAiCompatibleChunk bumps max_tokens on length-truncated empty reasoner reply and reports diagnostics", async () => {
  const mod = await loadCiReview();
  const calls = [];
  const recovered = await mod.invokeOpenAiCompatibleChunk({
    apiBase: "https://api.deepseek.com/v1",
    apiKey: "sk-reasoner-retry-111",
    model: "deepseek-reasoner",
    maxTokens: 16384,
    timeoutMs: 5000,
    messages: mod.buildApiMessages(makeDiffContext(1)),
    async fetchImpl(_url, init) {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (calls.length === 1) {
        return new Response(
          JSON.stringify({
            choices: [{ finish_reason: "length", message: { reasoning_content: "long thinking...", content: "" } }],
            usage: { prompt_tokens: 500, completion_tokens: 16384, completion_tokens_details: { reasoning_tokens: 16384 } },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ summary: "recovered", findings: [] }) } }],
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(recovered.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].max_tokens, 16384);
  assert.equal(calls[1].max_tokens, 32768);
  assert.equal(calls[1].messages.some((m) => m.role === "assistant" && m.content === ""), false);
  assert.equal(calls[1].messages.map((m) => m.role).join(","), "system,user");

  const failed = await mod.invokeOpenAiCompatibleChunk({
    apiBase: "https://api.deepseek.com/v1",
    apiKey: "sk-reasoner-fail-222",
    model: "deepseek-reasoner",
    maxTokens: 16384,
    timeoutMs: 5000,
    messages: mod.buildApiMessages(makeDiffContext(1)),
    async fetchImpl() {
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: "length", message: { reasoning_content: "still thinking", content: "" } }],
          usage: { prompt_tokens: 500, completion_tokens: 32768, completion_tokens_details: { reasoning_tokens: 32768 } },
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /finish_reason=length/);
  assert.match(failed.error, /completion_tokens=32768/);
  assert.match(failed.error, /reasoning_tokens=32768/);
  assert.match(failed.error, /max_tokens=32768/);
});

test("invokeOpenAiCompatibleChunk drops response_format when stop returns blank content", async () => {
  const mod = await loadCiReview();
  const calls = [];
  const res = await mod.invokeOpenAiCompatibleChunk({
    apiBase: "https://api.deepseek.com/v1",
    apiKey: "sk-stop-blank-333",
    model: "deepseek-reasoner",
    maxTokens: 16384,
    timeoutMs: 5000,
    messages: mod.buildApiMessages(makeDiffContext(1)),
    async fetchImpl(_url, init) {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (calls.length === 1) {
        return new Response(
          JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "   " } }] }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ summary: "ok", findings: [] }) } }] }),
        { status: 200 },
      );
    },
  });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 2);
  assert.equal("response_format" in calls[0], true);
  assert.equal("response_format" in calls[1], false);
  assert.equal(calls[1].messages.some((m) => m.role === "assistant"), false);
});

test("parseCiReviewArgs uses smaller default chunk bytes for reasoning models and falls back to deepseek-chat on length truncation", async () => {
  const mod = await loadCiReview();
  assert.equal(mod.parseCiReviewArgs([], {}).maxDiffBytes, 24000);
  assert.equal(mod.parseCiReviewArgs(["--model", "deepseek-chat"], {}).maxDiffBytes, 60000);
  assert.equal(mod.parseCiReviewArgs(["--max-diff-bytes", "40000"], {}).maxDiffBytes, 40000);

  const calls = [];
  const verdict = await mod.runCiAiReview(makeDiffContext(2), {
    apiKey: "sk-fallback-test-444",
    apiBase: "https://api.deepseek.com/v1",
    model: "deepseek-reasoner",
    async invokeChunk(chunkOpts) {
      calls.push({ model: chunkOpts.model, maxTokens: chunkOpts.maxTokens });
      if (calls.length === 1) {
        return { ok: true, summary: "chunk1 ok", findings: [] };
      }
      if (calls.length === 2) {
        return {
          ok: false,
          error: "Schema validation failed after retry: model returned empty content (finish_reason=length, completion_tokens=32768, reasoning_tokens=32768, max_tokens=32768)",
        };
      }
      return { ok: true, summary: "chunk2 fallback ok", findings: [] };
    },
  });
  assert.equal(verdict.kind, "reviewed");
  assert.equal(verdict.status, "pass");
  assert.equal(verdict.meta.model, "deepseek-reasoner+deepseek-chat");
  assert.deepEqual(calls, [
    { model: "deepseek-reasoner", maxTokens: 16384 },
    { model: "deepseek-reasoner", maxTokens: 16384 },
    { model: "deepseek-chat", maxTokens: 4096 },
  ]);

  const partialJsonCalls = [];
  const partialVerdict = await mod.runCiAiReview(makeDiffContext(1), {
    apiKey: "sk-fallback-partial-555",
    apiBase: "https://api.deepseek.com/v1",
    model: "deepseek-reasoner",
    async fetchImpl(_url, init) {
      const body = JSON.parse(init.body);
      partialJsonCalls.push(body);
      if (partialJsonCalls.length <= 2) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "length",
                message: { reasoning_content: "long trace", content: '{"summary":"cut mid-str' },
              },
            ],
            usage: { prompt_tokens: 400, completion_tokens: 32768, completion_tokens_details: { reasoning_tokens: 32598 } },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ summary: "chat fallback ok", findings: [] }) } }],
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(partialVerdict.kind, "reviewed");
  assert.equal(partialVerdict.status, "pass");
  assert.equal(partialVerdict.meta.model, "deepseek-chat");
  assert.equal(partialJsonCalls.length, 3);
  assert.equal(partialJsonCalls[0].max_tokens, 16384);
  assert.equal(partialJsonCalls[1].max_tokens, 32768);
  assert.equal(partialJsonCalls[1].messages.some((m) => m.role === "assistant"), false);
  assert.equal(partialJsonCalls[2].model, "deepseek-chat");
});

test("runCiAiReview executes chunks with bounded concurrency, preserves deterministic order, and fails closed on chunk error", async () => {
  const mod = await loadCiReview();
  assert.equal(mod.parseCiReviewArgs([], {}).concurrency, 4);
  assert.equal(mod.parseCiReviewArgs(["--concurrency", "6"], {}).concurrency, 6);
  assert.equal(mod.parseCiReviewArgs(["--concurrency=3"], {}).concurrency, 3);
  assert.equal(mod.parseCiReviewArgs([], { AI_REVIEW_API_CONCURRENCY: "5" }).concurrency, 5);
  assert.throws(() => mod.parseCiReviewArgs(["--concurrency", "0"], {}), /positive integer/i);

  let inFlight = 0;
  let maxInFlight = 0;
  const verdict = await mod.runCiAiReview(makeDiffContext(6), {
    apiKey: "sk-parallel-test-12345",
    apiBase: "https://api.deepseek.com/v1",
    model: "deepseek-reasoner",
    concurrency: 3,
    async invokeChunk(chunkOpts) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const m = /\+export const v(\d+)/.exec(chunkOpts.messages[1].content);
      const idx = Number(m[1]);
      await new Promise((r) => setTimeout(r, (6 - idx) * 15));
      inFlight -= 1;
      return {
        ok: true,
        summary: `s${idx + 1}`,
        findings: [makeFinding({ severity: "warning", file: "changed.ts", line: idx + 1, title: `W${idx + 1}` })],
        usage: { prompt_tokens: idx + 1, completion_tokens: 1 },
      };
    },
  });
  assert.equal(verdict.kind, "reviewed");
  assert.equal(verdict.status, "warn");
  assert.equal(maxInFlight, 3);
  assert.equal(
    verdict.summary,
    "[chunk 1/6 pkg-1] s1 | [chunk 2/6 pkg-2] s2 | [chunk 3/6 pkg-3] s3 | [chunk 4/6 pkg-4] s4 | [chunk 5/6 pkg-5] s5 | [chunk 6/6 pkg-6] s6",
  );
  assert.deepEqual(verdict.findings.map((f) => f.title), ["W1", "W2", "W3", "W4", "W5", "W6"]);
  assert.deepEqual(verdict.meta.usage.map((u) => u.prompt_tokens), [1, 2, 3, 4, 5, 6]);

  const started = [];
  const errKey = "sk-abort-secret-999999";
  const errVerdict = await mod.runCiAiReview(makeDiffContext(6), {
    apiKey: errKey,
    apiBase: "https://api.deepseek.com/v1",
    model: "deepseek-reasoner",
    concurrency: 2,
    async invokeChunk(chunkOpts) {
      const m = /\+export const v(\d+)/.exec(chunkOpts.messages[1].content);
      const idx = Number(m[1]);
      started.push(idx);
      await new Promise((r) => setTimeout(r, idx === 0 ? 5 : 40));
      if (idx === 0) return { ok: false, error: `boom ${errKey}` };
      return { ok: true, summary: `s${idx}`, findings: [] };
    },
  });
  assert.equal(errVerdict.kind, "runner_error");
  assert.equal(errVerdict.reason.includes(errKey), false);
  assert.match(errVerdict.reason, /boom/);
  assert.ok(started.length < 6, `expected early stop after failure, started=${started.length}`);
});

test("invokeOpenAiCompatibleChunk retries once on AbortError, 5xx, and 429, and fails fast on 401", async () => {
  const mod = await loadCiReview();
  const baseOpts = {
    apiBase: "https://api.example.com/v1",
    apiKey: "sk-transient-retry-key",
    model: "deepseek-reasoner",
    maxTokens: 1024,
    timeoutMs: 5000,
    retryDelayMs: 0,
    messages: mod.buildApiMessages(makeDiffContext(1)),
  };
  const okResp = () =>
    new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: "recovered", findings: [] }) } }] }),
      { status: 200 },
    );

  // 1. Exact PR #145 AbortError recovers on single retry
  let abortCalls = 0;
  const abortRecovered = await mod.invokeOpenAiCompatibleChunk({
    ...baseOpts,
    async fetchImpl() {
      abortCalls += 1;
      if (abortCalls === 1) throw new DOMException("This operation was aborted", "AbortError");
      return okResp();
    },
  });
  assert.equal(abortRecovered.ok, true);
  assert.equal(abortCalls, 2);

  // 2. HTTP 503 recovers on single retry
  let s503Calls = 0;
  const s503Recovered = await mod.invokeOpenAiCompatibleChunk({
    ...baseOpts,
    async fetchImpl() {
      s503Calls += 1;
      if (s503Calls === 1) return new Response("service unavailable", { status: 503 });
      return okResp();
    },
  });
  assert.equal(s503Recovered.ok, true);
  assert.equal(s503Calls, 2);

  // 3. HTTP 429 recovers on single retry
  let s429Calls = 0;
  const s429Recovered = await mod.invokeOpenAiCompatibleChunk({
    ...baseOpts,
    async fetchImpl() {
      s429Calls += 1;
      if (s429Calls === 1) return new Response("rate limited", { status: 429 });
      return okResp();
    },
  });
  assert.equal(s429Recovered.ok, true);
  assert.equal(s429Calls, 2);

  // 4. Persistent AbortError / 502 fails closed after exactly 1 retry
  let persistentAbortCalls = 0;
  const persistentAbort = await mod.invokeOpenAiCompatibleChunk({
    ...baseOpts,
    async fetchImpl() {
      persistentAbortCalls += 1;
      throw new DOMException("This operation was aborted", "AbortError");
    },
  });
  assert.equal(persistentAbort.ok, false);
  assert.equal(persistentAbortCalls, 2);
  assert.match(persistentAbort.error, /aborted/i);

  let persistent502Calls = 0;
  const persistent502 = await mod.invokeOpenAiCompatibleChunk({
    ...baseOpts,
    async fetchImpl() {
      persistent502Calls += 1;
      return new Response("bad gateway", { status: 502 });
    },
  });
  assert.equal(persistent502.ok, false);
  assert.equal(persistent502Calls, 2);
  assert.match(persistent502.error, /API HTTP 502/);

  // 5. Non-retryable HTTP 401 fails immediately without retry
  let authCalls = 0;
  const authFailed = await mod.invokeOpenAiCompatibleChunk({
    ...baseOpts,
    async fetchImpl() {
      authCalls += 1;
      return new Response("unauthorized", { status: 401 });
    },
  });
  assert.equal(authFailed.ok, false);
  assert.equal(authCalls, 1);
  assert.match(authFailed.error, /API HTTP 401/);
});

test("deterministic findingId, HTML-safe embedded state, and /wxtz-arbitrate zero-API-rerun Owner arbitration enforce all attack guards", async () => {
  const { spawnSync } = await import("node:child_process");
  const mod = await loadCiReview();
  const aiMod = await import(pathToFileURL(AI_REVIEW_SCRIPT).href);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ci-arbitrate-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    fs.mkdirSync(path.join(dir, "packages/cloud/src/kit"), { recursive: true });
    fs.mkdirSync(path.join(dir, "packages/admin/src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "packages/cloud/src/kit/parse.ts"), "export const parseOk = (s) => s.trim();\n", "utf8");
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    fs.writeFileSync(path.join(dir, "packages/admin/src/sharedDoudianRules.js"), "export const r = 1;\n", "utf8");
    git("add", ".");
    git("commit", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    git("checkout", "-b", "feat/lockfile-only");
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters: {}\n", "utf8");
    fs.writeFileSync(path.join(dir, "packages/admin/src/sharedDoudianRules.js"), "export const r = 2;\n", "utf8");
    git("add", ".");
    git("commit", "-m", "chore: sync lockfile and generated rules");
    const lockOnlySha = git("rev-parse", "HEAD");
    const lockCommentPath = path.join(dir, "lock-comment.md");
    const cleanEnv = { ...process.env };
    delete cleanEnv.DEEPSEEK_API_KEY;
    delete cleanEnv.AI_REVIEW_API_KEY;
    const lockRun = spawnSync(
      process.execPath,
      [CI_REVIEW_SCRIPT, "--base", baseSha, "--head", lockOnlySha, "--comment-out", lockCommentPath, "--json"],
      { cwd: dir, env: cleanEnv, encoding: "utf8" },
    );
    assert.equal(lockRun.status, 0, lockRun.stderr);
    const lockVerdict = JSON.parse(lockRun.stdout);
    assert.equal(lockVerdict.status, "pass");
    assert.match(fs.readFileSync(lockCommentPath, "utf8"), /### AI PR Review — PASS/);

    git("checkout", "-b", "feat/real-change", baseSha);
    fs.writeFileSync(
      path.join(dir, "packages/cloud/src/kit/parse.ts"),
      "export const parseOk = (s) => String(s ?? '').trim();\nexport const line2 = true;\n",
      "utf8",
    );
    git("add", ".");
    git("commit", "-m", "feat: update parse helper");
    const headSha = git("rev-parse", "HEAD");

    const f1 = makeFinding({
      scope: "introduced",
      severity: "blocker",
      file: "packages/cloud/src/kit/parse.ts",
      line: 1,
      category: "security",
      title: "False positive boundary check",
      detail: 'Contains tricky HTML comment closer --> and -- and JSON closer "} plus </script> inside detail.',
    });
    const f2 = makeFinding({
      scope: "introduced",
      severity: "blocker",
      file: "packages/cloud/src/kit/parse.ts",
      line: 2,
      category: "correctness",
      title: "Second false positive blocker",
      detail: "Second detail.",
    });
    const w1 = makeFinding({
      scope: "preexisting",
      severity: "blocker",
      file: "packages/cloud/src/kit/parse.ts",
      line: 1,
      category: "other",
      title: "Old note",
    });

    const gated1 = aiMod.applyAiReviewGate([f1, f2, w1]);
    const gated2 = aiMod.applyAiReviewGate([f1, f2, w1]);
    assert.deepEqual(
      gated1.findings.map((x) => x.findingId),
      gated2.findings.map((x) => x.findingId),
    );
    const [fid1, fid2, wid1] = gated1.findings.map((x) => x.findingId);
    assert.match(fid1, /^F-[0-9a-f]{8}$/);
    assert.match(fid2, /^F-[0-9a-f]{8}$/);
    assert.match(wid1, /^F-[0-9a-f]{8}$/);
    assert.notEqual(fid1, fid2);

    const dupGated = aiMod.applyAiReviewGate([
      { ...f1, findingId: "F-00000000" },
      { ...f1, detail: "another detail" },
    ]);
    assert.equal(dupGated.findings.length, 2);
    assert.equal(dupGated.findings[0].findingId, fid1);
    assert.notEqual(dupGated.findings[0].findingId, "F-00000000");
    assert.notEqual(dupGated.findings[0].findingId, dupGated.findings[1].findingId);

    const initialVerdict = {
      kind: "reviewed",
      ok: false,
      exitCode: 1,
      status: "block",
      summary: "Found 2 candidate blockers quoting <!-- wxtz-ci-ai-review-state-v2: ZmFrZQ --> in summary.",
      baseFindings: gated1.findings,
      findings: gated1.findings,
      blockers: gated1.blockers,
      warnings: gated1.warnings,
      meta: {
        model: "deepseek-reasoner",
        chunkCount: 1,
        reviewedChunkCount: 1,
        cappedChunkCount: 0,
        truncatedBytes: 0,
        downgradedCount: gated1.downgradedCount,
        outsideDiffFileCount: 0,
      },
    };
    const initialBotBody = mod.formatPrReviewComment(initialVerdict, {
      model: "deepseek-reasoner",
      headSha,
    });
    assert.match(initialBotBody, new RegExp(`\\[${fid1}\\]\\[BLOCKER\\]`));
    assert.match(initialBotBody, new RegExp(`\\[${fid2}\\]\\[BLOCKER\\]`));
    const parsedState = mod.extractReviewStateFromCommentBody(initialBotBody);
    assert.ok(parsedState, "Embedded state must round-trip cleanly even when detail contains -->, --, </script>, and }");
    assert.equal(parsedState.headSha, headSha);
    assert.equal(parsedState.baseFindings.length, 3);
    const initialStateSha256 = mod.extractReviewStateDigestFromCommentBody(initialBotBody);
    assert.match(initialStateSha256, /^[0-9a-f]{64}$/);
    assert.equal(
      mod.extractReviewStateFromCommentBody(initialBotBody, { expectedStateSha256: "0".repeat(64) }),
      null,
    );
    assert.equal(
      mod.extractReviewStateFromCommentBody(initialBotBody.replace("blockers=2", "blockers=0")),
      null,
    );
    assert.equal(mod.parseAndValidateEvidenceRef("packages/-flag/parse.ts:1").ok, false);
    assert.equal(mod.parseAndValidateEvidenceRef("dir:foo/parse.ts").ok, false);
    assert.equal(mod.verifyGitBlobAtCommit(dir, headSha, "packages/-flag/parse.ts"), false);
    assert.equal(mod.verifyGitBlobAtCommit(dir, headSha.slice(0, 7), "packages/cloud/src/kit/parse.ts"), false);

    const shortHeadBotBody = mod.formatPrReviewComment(initialVerdict, {
      model: "deepseek-reasoner",
      headSha: headSha.slice(0, 7),
    });
    assert.equal(
      mod.arbitrateExistingPrReview({
        comments: [{ id: 9, user: { login: "github-actions[bot]", type: "Bot" }, body: shortHeadBotBody }],
        headSha,
        rootDir: dir,
      }).ok,
      false,
    );
    assert.equal(
      mod.arbitrateExistingPrReview({
        comments: [
          {
            id: 9,
            user: { login: "github-actions[bot]", id: 41898282, type: "Bot" },
            performed_via_github_app: { id: 99999, slug: "spoofed-app" },
            body: initialBotBody,
          },
        ],
        headSha,
        rootDir: dir,
      }).ok,
      false,
    );

    assert.equal(
      mod.isTrustedGithubActionsBotComment({
        body: mod.PR_COMMENT_MARKER,
        user: { login: "github-actions[bot]", id: 41898282, type: "Bot" },
        performed_via_github_app: null,
      }),
      true,
    );

    const botComment = {
      id: 10,
      user: { login: "github-actions[bot]", id: 41898282, type: "Bot" },
      performed_via_github_app: { id: 15368, slug: "github-actions" },
      author_association: "NONE",
      body: initialBotBody,
    };

    const attackComments = [
      botComment,
      {
        id: 11,
        user: { login: "random-contributor", type: "User" },
        author_association: "CONTRIBUTOR",
        body: `/wxtz-arbitrate head_sha=${headSha} finding_id=${fid1} verdict=false_positive evidence_type=code_ref evidence_ref=packages/cloud/src/kit/parse.ts:1 reason="Route entry validates non-empty string before calling helper."`,
      },
      {
        id: 12,
        user: { login: "some-bot[bot]", type: "Bot" },
        author_association: "OWNER",
        body: `/wxtz-arbitrate head_sha=${headSha} finding_id=${fid1} verdict=false_positive evidence_type=code_ref evidence_ref=packages/cloud/src/kit/parse.ts:1 reason="Spoofed bot trying to claim OWNER association."`,
      },
      {
        id: 13,
        user: { login: "ookiisparrow", type: "User" },
        author_association: "OWNER",
        body: [
          `/wxtz-arbitrate head_sha=${headSha.slice(0, 7)} finding_id=${fid1} verdict=false_positive evidence_type=code_ref evidence_ref=packages/cloud/src/kit/parse.ts:1 reason="Short 7-char head_sha must be rejected."`,
          `/wxtz-arbitrate head_sha=${baseSha} finding_id=${fid1} verdict=false_positive evidence_type=code_ref evidence_ref=packages/cloud/src/kit/parse.ts:1 reason="Stale baseSha 40-char commit must not apply to headSha."`,
          `/wxtz-arbitrate head_sha=${headSha} finding_id=* verdict=false_positive evidence_type=code_ref evidence_ref=packages/cloud/src/kit/parse.ts:1 reason="Wildcard finding_id must be rejected strictly."`,
          `/wxtz-arbitrate head_sha=${headSha} finding_id=${fid1},${fid2} verdict=false_positive evidence_type=code_ref evidence_ref=packages/cloud/src/kit/parse.ts:1 reason="Comma-separated finding_id list must be rejected."`,
          `/wxtz-arbitrate head_sha=${headSha} finding_id=${fid1} verdict=false_positive evidence_type=code_ref evidence_ref=../secret.ts reason="Traversal path in evidence_ref must be rejected."`,
          `/wxtz-arbitrate head_sha=${headSha} finding_id=${fid1} verdict=false_positive evidence_type=code_ref evidence_ref=packages/cloud/src/kit reason="Directory path (tree, not blob) must be rejected."`,
          `/wxtz-arbitrate head_sha=${headSha} finding_id=${fid1} verdict=false_positive evidence_type=code_ref evidence_ref=packages/cloud/src/kit/missing.ts:1 reason="Nonexistent file in commit tree must be rejected."`,
          `/wxtz-arbitrate head_sha=${headSha} finding_id=${fid1} verdict=false_positive evidence_type=code_ref evidence_ref=packages/cloud/src/kit/parse.ts:1 reason="too short"`,
          `/wxtz-arbitrate head_sha=${headSha} finding_id=${fid1} verdict=false_positive evidence_type=code_ref evidence_ref=packages/cloud/src/kit/parse.ts:1 reason="aaaaaaaaaaaaaaaaaaaaaaaa"`,
        ].join("\n"),
      },
    ];

    const rejectedRes = mod.arbitrateExistingPrReview({
      comments: attackComments,
      headSha,
      rootDir: dir,
    });
    assert.equal(rejectedRes.ok, false);
    assert.equal(rejectedRes.exitCode, 1);
    assert.equal(rejectedRes.verdict.status, "block");
    assert.equal(rejectedRes.verdict.blockers.length, 2);
    assert.match(rejectedRes.commentBody, /### AI PR Review — BLOCK/);
    assert.match(rejectedRes.commentBody, /#### Rejected Arbitration Directives/);

    const partialComments = [
      ...attackComments,
      {
        id: 20,
        user: { login: "ookiisparrow", type: "User" },
        author_association: "OWNER",
        body: `/wxtz-arbitrate head_sha=${headSha} finding_id=${fid1} verdict=false_positive evidence_type=code_ref evidence_ref=packages/cloud/src/kit/parse.ts:1-2 reason="Route parse layer already narrows and validates string input; verdict=false_positive holds."`,
      },
    ];
    const partialRes = mod.arbitrateExistingPrReview({
      comments: partialComments,
      headSha,
      rootDir: dir,
    });
    assert.equal(partialRes.ok, false);
    assert.equal(partialRes.exitCode, 1);
    assert.equal(partialRes.verdict.status, "block");
    assert.equal(partialRes.verdict.blockers.length, 1);
    assert.equal(partialRes.verdict.meta.arbitratedBlockerCount, 1);

    const fullComments = [
      { ...botComment, id: 25, body: partialRes.commentBody },
      partialComments[partialComments.length - 1],
      {
        id: 30,
        user: { login: "ookiisparrow", type: "User" },
        author_association: "OWNER",
        body: [
          "/wxtz-arbitrate",
          `head_sha=${headSha}`,
          `finding_id=${fid2}`,
          "verdict=false_positive",
          "evidence_type=test",
          "evidence_ref=packages/cloud/src/kit/parse.ts:2",
          "reason=Covered by boundary unit test proving boolean flag is strictly internal and read-only.",
        ].join("\n"),
      },
    ];
    const commentsInPath = path.join(dir, "pr-comments.json");
    const arbitratedOutPath = path.join(dir, "arbitrated-comment.md");
    fs.writeFileSync(commentsInPath, JSON.stringify(fullComments), "utf8");

    const cliArb = spawnSync(
      process.execPath,
      [
        CI_REVIEW_SCRIPT,
        "--arbitrate-only",
        "--head",
        headSha,
        "--expected-state-sha256",
        initialStateSha256,
        "--comments-in",
        commentsInPath,
        "--comment-out",
        arbitratedOutPath,
        "--json",
      ],
      { cwd: dir, env: cleanEnv, encoding: "utf8" },
    );
    assert.equal(cliArb.status, 0, cliArb.stderr);
    const mismatchedDigestArb = spawnSync(
      process.execPath,
      [
        CI_REVIEW_SCRIPT,
        "--arbitrate-only",
        "--head",
        headSha,
        "--expected-state-sha256",
        "0".repeat(64),
        "--comments-in",
        commentsInPath,
      ],
      { cwd: dir, env: cleanEnv, encoding: "utf8" },
    );
    assert.equal(mismatchedDigestArb.status, 1);
    const cliVerdict = JSON.parse(cliArb.stdout);
    assert.equal(cliVerdict.status, "pass_with_arbitration");
    assert.equal(cliVerdict.blockers.length, 0);
    assert.equal(cliVerdict.warnings.length, 1);
    assert.equal(cliVerdict.meta.arbitratedBlockerCount, 2);

    const finalComment = fs.readFileSync(arbitratedOutPath, "utf8");
    assert.match(finalComment, /### AI PR Review — PASS_WITH_ARBITRATION/);
    assert.match(finalComment, /blockers=0 \| warnings=1 \| downgraded=1 \| arbitratedBlockers=2 \| commit=`/);
    assert.match(finalComment, /#### Owner Arbitrations/);
    assert.match(finalComment, new RegExp(fid1));
    assert.match(finalComment, new RegExp(fid2));

    const truncatedVerdict = mod.applyOwnerArbitrationsToVerdict(
      {
        ...initialVerdict,
        meta: { ...initialVerdict.meta, truncatedBytes: 128 },
      },
      mod.evaluateOwnerArbitrationComments(fullComments, { headSha, rootDir: dir }),
    );
    assert.equal(Array.isArray(truncatedVerdict.arbitrations), true);
    assert.equal(truncatedVerdict.arbitrations.length, 2);
    assert.equal(Array.isArray(truncatedVerdict.rejectedArbitrations), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

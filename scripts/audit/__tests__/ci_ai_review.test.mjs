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

test("ai-review.yml workflow stages parallel workflow_run (Verify requested) safely without checking out PR code and never logs secrets", () => {
  const yaml = fs.readFileSync(WORKFLOW_FILE, "utf8");
  for (const pattern of [
    /^\s*pull_request:/m,
    /^\s*workflow_run:/m,
    /-\s*Verify\b/,
    /-\s*requested\b/,
    /github\.event\.workflow_run\.head_repository\.full_name\s*==\s*github\.repository/,
    /group:\s*ai-review-\$\{\{\s*github\.event_name\s*\}\}-\$\{\{\s*github\.event\.workflow_run\.head_branch\s*\|\|\s*github\.event\.issue\.number\s*\|\|\s*github\.event\.pull_request\.number\s*\|\|\s*github\.run_id\s*\}\}/,
    /cancel-in-progress:\s*\$\{\{\s*github\.event_name\s*!=\s*'issue_comment'\s*\}\}/,
    /contents:\s*read/,
    /pull-requests:\s*write/,
    /checks:\s*write/,
    /ref:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/,
    /persist-credentials:\s*false/,
    /git fetch --no-tags origin "\$PR_BASE_SHA" "\$PR_HEAD_SHA"/,
    /node scripts\/check-stitch-territory\.mjs --author "\$PR_AUTHOR" --head-ref "\$PR_HEAD_REF" --title "\$PR_TITLE" --base "\$PR_BASE_SHA" --head "\$PR_HEAD_SHA"/,
    /github\.rest\.checks\.create/,
    /github\.rest\.checks\.update/,
    /DEEPSEEK_API_KEY/,
    /timeout-minutes:\s*20/,
    /AI_REVIEW_API_MAX_TOKENS:\s*\$\{\{\s*vars\.AI_REVIEW_API_MAX_TOKENS\s*\}\}/,
    /AI_REVIEW_API_MAX_CHUNKS:\s*\$\{\{\s*vars\.AI_REVIEW_API_MAX_CHUNKS\s*\}\}/,
    /AI_REVIEW_API_CONCURRENCY:\s*\$\{\{\s*vars\.AI_REVIEW_API_CONCURRENCY\s*\}\}/,
    /--base "\$PR_BASE_SHA" --head "\$PR_HEAD_SHA" --advisory/,
    /skip=true/,
    /<!-- wxtz-ci-ai-review -->/,
  ]) {
    assert.match(yaml, pattern);
  }
  assert.doesNotMatch(yaml, /^\s*pull_request_target:/m);
  assert.doesNotMatch(yaml, /echo\s+.*\$(\{)?(DEEPSEEK|AI_REVIEW)_API_KEY\b/);
  assert.doesNotMatch(yaml, /printenv\s+.*API_KEY/);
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

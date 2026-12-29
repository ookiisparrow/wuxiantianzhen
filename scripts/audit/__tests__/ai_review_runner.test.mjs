import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const AI_REVIEW_SCRIPT = path.join(ROOT, "scripts/ai-review.mjs");
const RUNNER_SCRIPT = path.join(ROOT, "scripts/ai-review-runner.mjs");
const RECEIPT_SCRIPT = path.join(ROOT, "scripts/ai-review-receipt.mjs");

async function loadModules() {
  const [runner, receipt, review] = await Promise.all([
    import(pathToFileURL(RUNNER_SCRIPT).href),
    import(pathToFileURL(RECEIPT_SCRIPT).href),
    import(pathToFileURL(AI_REVIEW_SCRIPT).href),
  ]);
  return { runner, receipt, review };
}

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-claude-runner-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Test Bot"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), "/.local-dev/\n", "utf8");
  fs.writeFileSync(path.join(dir, "README.md"), "init\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

function makeFakeClaude(dir, name, jsBody) {
  const jsPath = path.join(dir, `${name}.mjs`);
  const shPath = path.join(dir, name);
  fs.writeFileSync(jsPath, jsBody, "utf8");
  fs.writeFileSync(
    shPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(jsPath)} "$@"\n`,
    "utf8",
  );
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

function buildIsolatedReviewEnv(binDir, overrides = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.startsWith("AI_REVIEW_") ||
      key.startsWith("WXTZ_") ||
      key === "CLAUDE_CODE_OAUTH_TOKEN" ||
      key === "ANTHROPIC_API_KEY"
    ) {
      continue;
    }
    env[key] = value;
  }
  return {
    ...env,
    PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    ...overrides,
  };
}

test("isExecutableCommand ignores win32 .cmd/.bat shims incompatible with shell-less spawnSync", async () => {
  const { runner } = await loadModules();
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-win32-probe-"));
  try {
    const cmdShim = path.join(binDir, "claude.cmd");
    const batShim = path.join(binDir, "agy.bat");
    fs.writeFileSync(cmdShim, "@echo off\r\n", "utf8");
    fs.writeFileSync(batShim, "@echo off\r\n", "utf8");
    fs.chmodSync(cmdShim, 0o755);
    fs.chmodSync(batShim, 0o755);

    assert.equal(runner.isExecutableCommand("claude", { PATH: binDir }, "win32"), false);
    assert.equal(runner.isExecutableCommand("agy", { PATH: binDir }, "win32"), false);
    assert.equal(runner.isExecutableCommand(cmdShim, {}, "win32"), false);
    assert.equal(runner.isExecutableCommand("claude.cmd", { PATH: binDir }, "win32"), false);

    const exeBin = path.join(binDir, "claude.exe");
    fs.writeFileSync(exeBin, "MZ", "utf8");
    fs.chmodSync(exeBin, 0o755);

    assert.equal(runner.isExecutableCommand("claude", { PATH: binDir }, "win32"), true);
    assert.equal(runner.isExecutableCommand("claude", { Path: binDir }, "win32"), true);
    assert.equal(runner.isExecutableCommand(exeBin, {}, "win32"), true);
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("resolveActiveRunner handles auto precedence, explicit bin overrides, and fail-closed absence", async () => {
  const { runner } = await loadModules();

  const preferAgy = runner.resolveActiveRunner({
    runner: "auto",
    commandExists: (bin) => bin === "agy" || bin === "claude",
  });
  assert.equal(preferAgy.runner, "agy");

  const fallbackClaude = runner.resolveActiveRunner({
    runner: "auto",
    commandExists: (bin) => bin === "claude",
  });
  assert.equal(fallbackClaude.runner, "claude");

  const neither = runner.resolveActiveRunner({
    runner: "auto",
    commandExists: () => false,
  });
  assert.equal(neither.runner, "none");
  assert.match(neither.reason, /CLAUDE_CODE_OAUTH_TOKEN/);

  const explicitAgy = runner.resolveActiveRunner({
    runner: "auto",
    agyBin: "/missing/agy",
    explicitAgyBin: true,
    commandExists: (bin) => bin === "claude",
  });
  assert.equal(explicitAgy.runner, "agy");
  assert.equal(explicitAgy.bin, "/missing/agy");

  const explicitClaude = runner.resolveActiveRunner({
    runner: "auto",
    claudeBin: "/custom/claude",
    explicitClaudeBin: true,
    commandExists: (bin) => bin === "agy",
  });
  assert.equal(explicitClaude.runner, "claude");
  assert.equal(explicitClaude.bin, "/custom/claude");

  assert.throws(() => runner.parseRunnerMode("invalid-runner"), /Invalid --runner value/);
});

test("buildClaudeCliArgs and buildClaudeChildEnv enforce subscription OAuth contract and model allowlist", async () => {
  const { runner } = await loadModules();

  const mappedSonnet = runner.buildClaudeCliArgs({
    schemaText: '{"type":"object"}',
    modelArg: "claude-sonnet-5-5",
    effort: "medium",
  });
  assert.equal(mappedSonnet.ok, true);
  assert.equal(mappedSonnet.mappedModel, "sonnet");
  assert.equal(mappedSonnet.args.includes("--bare"), false);
  assert.equal(mappedSonnet.args.includes("-p"), true);
  assert.equal(mappedSonnet.args.includes("--safe-mode"), true);
  assert.equal(mappedSonnet.args.includes("--disable-slash-commands"), true);
  assert.equal(mappedSonnet.args.includes("--no-session-persistence"), true);
  assert.equal(mappedSonnet.args[mappedSonnet.args.indexOf("--tools") + 1], "");
  assert.equal(mappedSonnet.args[mappedSonnet.args.indexOf("--output-format") + 1], "json");
  assert.equal(mappedSonnet.args[mappedSonnet.args.indexOf("--json-schema") + 1], '{"type":"object"}');
  assert.equal(mappedSonnet.args[mappedSonnet.args.indexOf("--model") + 1], "sonnet");
  assert.equal(mappedSonnet.args[mappedSonnet.args.indexOf("--effort") + 1], "medium");

  const mappedOpus = runner.mapModelForClaudeCli("claude-opus-5-5");
  assert.deepEqual(mappedOpus, { ok: true, model: "opus" });

  const nativeClaude = runner.mapModelForClaudeCli("claude-sonnet-4-6");
  assert.deepEqual(nativeClaude, { ok: true, model: "claude-sonnet-4-6" });

  const rejectedNonClaude = runner.mapModelForClaudeCli("gemini-2.5-pro");
  assert.equal(rejectedNonClaude.ok, false);
  assert.match(rejectedNonClaude.reason, /invalid model selection/i);

  const oauthEnv = runner.buildClaudeChildEnv({
    PATH: "/usr/bin",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
    ANTHROPIC_API_KEY: "sk-ant-should-be-stripped",
    ANTHROPIC_AUTH_TOKEN: "tok-should-be-stripped",
    ANTHROPIC_BASE_URL: "https://proxy.example.com",
  });
  assert.equal(oauthEnv.CLAUDE_CODE_OAUTH_TOKEN, "oauth-secret");
  assert.equal("ANTHROPIC_API_KEY" in oauthEnv, false);
  assert.equal("ANTHROPIC_AUTH_TOKEN" in oauthEnv, false);
  assert.equal("ANTHROPIC_BASE_URL" in oauthEnv, false);

  const apiKeyAllowedEnv = runner.buildClaudeChildEnv({
    AI_REVIEW_CLAUDE_ALLOW_API_KEY: "1",
    ANTHROPIC_API_KEY: "sk-ant-explicit",
    ANTHROPIC_AUTH_TOKEN: "tok-explicit",
    ANTHROPIC_BASE_URL: "https://proxy.example.com",
  });
  assert.equal(apiKeyAllowedEnv.ANTHROPIC_API_KEY, "sk-ant-explicit");
  assert.equal(apiKeyAllowedEnv.ANTHROPIC_AUTH_TOKEN, "tok-explicit");
  assert.equal(apiKeyAllowedEnv.ANTHROPIC_BASE_URL, "https://proxy.example.com");

  assert.equal(runner.parseDurationMs(180_000), 180_000);
  assert.equal(runner.parseDurationMs("180s"), 180_000);
  assert.equal(runner.parseDurationMs("3m"), 180_000);
  assert.equal(runner.parseDurationMs("1h"), 3_600_000);
  assert.equal(runner.parseDurationMs("2500ms"), 2_500);
  assert.equal(runner.parseDurationMs("180000"), 180_000);
  assert.equal(runner.parseDurationMs("180", 60_000), 60_000);
  assert.equal(runner.parseDurationMs("180000", 45_000), 45_000);
});

test("evaluateClaudeReviewOutput parses valid envelopes and fails closed on errors, timeouts, and non-Claude models", async () => {
  const { runner } = await loadModules();

  const okRes = runner.evaluateClaudeReviewOutput({
    exitCode: 0,
    stdout: JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 4200,
      structured_output: { summary: "Looks clean", findings: [] },
      modelUsage: {
        "claude-sonnet-4-6": { inputTokens: 1200, outputTokens: 200 },
        "claude-haiku-4-5": { inputTokens: 0, outputTokens: 0 },
      },
    }),
    stderr: "",
  });
  assert.equal(okRes.kind, "reviewed");
  assert.equal(okRes.status, "pass");
  assert.equal(okRes.meta.model, "claude-sonnet-4-6");
  assert.equal(okRes.meta.modelAuthoritative, true);
  assert.equal(okRes.meta.durationSeconds, 4.2);

  const timeoutRes = runner.evaluateClaudeReviewOutput({ timedOut: true, timeoutLabel: "180s", stderr: "" });
  assert.equal(timeoutRes.kind, "runner_error");
  assert.match(timeoutRes.reason, /timed out/i);

  const authFail = runner.evaluateClaudeReviewOutput({
    exitCode: 1,
    stdout: JSON.stringify({ is_error: true, result: "Not logged in · Please run /login" }),
    stderr: "",
  });
  assert.equal(authFail.kind, "runner_error");
  assert.match(authFail.reason, /CLAUDE_CODE_OAUTH_TOKEN/);

  const subtypeErr = runner.evaluateClaudeReviewOutput({
    exitCode: 0,
    stdout: JSON.stringify({ is_error: false, subtype: "error_max_turns", result: "stopped" }),
    stderr: "",
  });
  assert.equal(subtypeErr.kind, "runner_error");
  assert.match(subtypeErr.reason, /subtype/);

  const spoofedModel = runner.evaluateClaudeReviewOutput({
    exitCode: 0,
    stdout: JSON.stringify({
      is_error: false,
      subtype: "success",
      structured_output: { summary: "ok", findings: [] },
      modelUsage: { "gemini-2.5-pro": { inputTokens: 500, outputTokens: 100 } },
    }),
    stderr: "",
  });
  assert.equal(spoofedModel.kind, "runner_error");
  assert.match(spoofedModel.reason, /non-Claude model/i);
});

test("ai-review.mjs auto-selects claude runner, strips ANTHROPIC_API_KEY, and produces a genuine v4 Claude receipt", async () => {
  const { receipt } = await loadModules();
  const repoDir = initTempRepo();
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-claude-bin-"));
  const logPath = path.join(binDir, "capture.json");
  try {
    runGit(repoDir, ["checkout", "-b", "feat/demo"]);
    fs.writeFileSync(path.join(repoDir, "feature.txt"), "hello cloud claude\n", "utf8");
    runGit(repoDir, ["add", "feature.txt"]);
    runGit(repoDir, ["commit", "-m", "feat: add demo file"]);

    const baseSha = runGit(repoDir, ["rev-parse", "main"]);
    const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    makeFakeClaude(
      binDir,
      "claude",
      `import fs from "node:fs";
const stdin = fs.readFileSync(0, "utf8");
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  stdinLen: stdin.length,
  hasDiff: stdin.includes("hello cloud claude"),
  hasOauth: Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN),
  hasApiKey: "ANTHROPIC_API_KEY" in process.env,
}));
process.stdout.write(JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  duration_ms: 1500,
  structured_output: { summary: "Clean feature addition", findings: [] },
  modelUsage: { "claude-sonnet-4-6": { inputTokens: 800, outputTokens: 120 } },
}));
`,
    );

    const run = spawnSync(
      process.execPath,
      [AI_REVIEW_SCRIPT, "--base", "main", "--model", "claude-sonnet-5-5", "--no-fallback", "--json"],
      {
        cwd: repoDir,
        encoding: "utf8",
        env: buildIsolatedReviewEnv(binDir, {
          CLAUDE_CODE_OAUTH_TOKEN: "test-oauth-token",
          ANTHROPIC_API_KEY: "sk-ant-must-not-leak",
        }),
      },
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);

    const verdict = JSON.parse(run.stdout);
    assert.equal(verdict.status, "pass");
    assert.equal(verdict.meta.runner, "claude");
    assert.equal(verdict.meta.reviewerVendor, "anthropic");
    assert.equal(verdict.meta.reviewerModel, "claude-sonnet-4-6");

    const captured = JSON.parse(fs.readFileSync(logPath, "utf8"));
    assert.equal(captured.hasDiff, true);
    assert.equal(captured.hasOauth, true);
    assert.equal(captured.hasApiKey, false);
    assert.equal(captured.argv.includes("--bare"), false);
    assert.equal(captured.argv[captured.argv.indexOf("--model") + 1], "sonnet");
    assert.doesNotThrow(() => JSON.parse(captured.argv[captured.argv.indexOf("--json-schema") + 1]));

    const evalRes = receipt.evaluateAiReviewReceiptForCommit(repoDir, {
      headCommit: headSha,
      baseCommit: baseSha,
    });
    assert.equal(evalRes.ok, true, evalRes.reason);
    assert.equal(evalRes.receipt.schemaVersion, 4);
    assert.equal(evalRes.receipt.reviewerVendor, "anthropic");
    assert.equal(evalRes.receipt.reviewerModel, "claude-sonnet-4-6");
    assert.equal(receipt.isGenuineClaudePassReceipt(evalRes.receipt), true);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("claude runner fails closed on quota error (never falls back to Gemini) and on spoofed model output", async () => {
  const { receipt } = await loadModules();
  const repoDir = initTempRepo();
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-claude-fail-"));
  const agySentinelPath = path.join(binDir, "agy-called.json");
  const claudeCallsPath = path.join(binDir, "claude-calls.jsonl");
  try {
    fs.writeFileSync(path.join(repoDir, "README.md"), "modified\n", "utf8");

    makeFakeClaude(
      binDir,
      "agy",
      `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(agySentinelPath)}, JSON.stringify({ argv: process.argv.slice(2) }));
process.stdout.write(JSON.stringify({
  status: "SUCCESS",
  model: "gemini-2.5-pro",
  structured_output: { summary: "unexpected fallback", findings: [] },
}));
`,
    );

    const quotaBin = makeFakeClaude(
      binDir,
      "claude-quota",
      `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(claudeCallsPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write(JSON.stringify({ is_error: true, result: "HTTP 429 rate limit exceeded" }));
process.exit(1);
`,
    );

    const isolatedEnv = buildIsolatedReviewEnv(binDir, {
      CLAUDE_CODE_OAUTH_TOKEN: "test-oauth-token",
    });

    const quotaRun = spawnSync(
      process.execPath,
      [AI_REVIEW_SCRIPT, "--claude-bin", quotaBin, "--model", "claude-sonnet-5-5", "--json"],
      { cwd: repoDir, encoding: "utf8", env: isolatedEnv },
    );
    assert.equal(quotaRun.status, 2);
    const quotaJson = JSON.parse(quotaRun.stdout);
    assert.equal(quotaJson.kind, "runner_error");
    assert.equal(fs.existsSync(agySentinelPath), false, "sentinel agy must never be invoked on Claude quota error");
    const claudeCalls = fs.readFileSync(claudeCallsPath, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(claudeCalls.length, 1, "claude runner must fail closed on first quota error without fallback retry");
    assert.equal(fs.existsSync(receipt.getAiReviewReceiptPath(repoDir)), false);

    const spoofBin = makeFakeClaude(
      binDir,
      "claude-spoof",
      `process.stdout.write(JSON.stringify({
  is_error: false,
  subtype: "success",
  structured_output: { summary: "spoofed", findings: [] },
  modelUsage: { "gpt-5": { inputTokens: 100, outputTokens: 20 } },
}));
`,
    );

    const spoofRun = spawnSync(
      process.execPath,
      [AI_REVIEW_SCRIPT, "--claude-bin", spoofBin, "--model", "claude-sonnet-5-5", "--no-fallback", "--json"],
      { cwd: repoDir, encoding: "utf8", env: isolatedEnv },
    );
    assert.equal(spoofRun.status, 2);
    const spoofJson = JSON.parse(spoofRun.stdout);
    assert.equal(spoofJson.kind, "runner_error");
    assert.equal(fs.existsSync(agySentinelPath), false);
    assert.equal(fs.existsSync(receipt.getAiReviewReceiptPath(repoDir)), false);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

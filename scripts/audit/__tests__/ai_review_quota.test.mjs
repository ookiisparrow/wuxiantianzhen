import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const AI_REVIEW_SCRIPT = path.join(ROOT, "scripts/ai-review.mjs");
const QUOTA_SCRIPT = path.join(ROOT, "scripts/ai-review-quota.mjs");
const RECEIPT_SCRIPT = path.join(ROOT, "scripts/ai-review-receipt.mjs");

async function loadModules() {
  const [quota, receipt] = await Promise.all([
    import(pathToFileURL(QUOTA_SCRIPT).href),
    import(pathToFileURL(RECEIPT_SCRIPT).href),
  ]);
  return { quota, receipt };
}

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-quota-repo-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Test Bot"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "init\n", "utf8");
  runGit(dir, ["add", "README.md"]);
  runGit(dir, ["commit", "-m", "chore: init"]);
  return dir;
}

function writeFile(rootDir, relPath, content) {
  const abs = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function makeFakeQuotaAgy(binDir, { weekly, fiveHour, logPath }) {
  const scriptPath = path.join(binDir, "fake-agy.mjs");
  const shPath = path.join(binDir, "fake-agy.sh");
  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "usage") {
  process.stdout.write(JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.95 },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.92 }
            ]
          },
          {
            name: "Claude and GPT models",
            description: "Claude Opus 5.5, Claude Sonnet 5.5",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: ${JSON.stringify(weekly)} },
              { id: "3p-5h", window: "5h", remaining_fraction: ${JSON.stringify(fiveHour)} }
            ]
          }
        ]
      }
    }
  }));
  process.exit(0);
}
const modelIdx = args.indexOf("--model");
const effortIdx = args.indexOf("--effort");
const promptIdx = args.indexOf("-p");
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  model: modelIdx >= 0 ? args[modelIdx + 1] : null,
  effort: effortIdx >= 0 ? args[effortIdx + 1] : null,
  prompt: promptIdx >= 0 ? args[promptIdx + 1] : ""
}) + "\\n");
process.stdout.write(JSON.stringify({
  status: "SUCCESS",
  duration_seconds: 0.2,
  structured_output: { summary: "ok", findings: [] }
}));
`,
    "utf8",
  );
  fs.writeFileSync(shPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`, "utf8");
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

test("parseAgyUsageOutput parses real envelope, missing buckets, malformed JSON, and non-zero exit", async () => {
  const { quota } = await loadModules();
  const realSample = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.97, reset_time: "2027-01-06T08:45:34Z" },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.96, reset_time: "2026-12-30T17:48:57Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 0.55 },
              { id: "3p-5h", window: "5h", remaining_fraction: 0.32 },
            ],
          },
        ],
      },
    },
  });
  const okRes = quota.parseAgyUsageOutput({ exitCode: 0, stdout: realSample, stderr: "" });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.tier, "abundant");
  assert.equal(okRes.weeklyRemaining, 0.55);
  assert.equal(okRes.fiveHourRemaining, 0.32);
  assert.equal(okRes.geminiWeeklyRemaining, 0.97);
  assert.equal(okRes.geminiFiveHourRemaining, 0.96);

  const missing3p = quota.parseAgyUsageOutput({
    exitCode: 0,
    stdout: JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }),
    stderr: "",
  });
  assert.equal(missing3p.ok, false);
  assert.equal(missing3p.tier, "unavailable");

  const badJson = quota.parseAgyUsageOutput({ exitCode: 0, stdout: "{broken", stderr: "" });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.tier, "unavailable");

  const nonZero = quota.parseAgyUsageOutput({ exitCode: 1, stdout: "", stderr: "not logged in" });
  assert.equal(nonZero.ok, false);
  assert.equal(nonZero.tier, "unavailable");
  assert.match(nonZero.reason, /not logged in/);
});

test("classifyClaudeQuotaTier enforces exact abundant, conserve, reserve, and unavailable boundaries", async () => {
  const { quota } = await loadModules();
  assert.equal(quota.classifyClaudeQuotaTier({ weeklyRemaining: 0.4, fiveHourRemaining: 0.3 }), "abundant");
  assert.equal(quota.classifyClaudeQuotaTier({ weeklyRemaining: 0.399, fiveHourRemaining: 0.9 }), "conserve");
  assert.equal(quota.classifyClaudeQuotaTier({ weeklyRemaining: 0.9, fiveHourRemaining: 0.299 }), "conserve");
  assert.equal(quota.classifyClaudeQuotaTier({ weeklyRemaining: 0.15, fiveHourRemaining: 0.15 }), "conserve");
  assert.equal(quota.classifyClaudeQuotaTier({ weeklyRemaining: 0.149, fiveHourRemaining: 0.9 }), "reserve");
  assert.equal(quota.classifyClaudeQuotaTier({ weeklyRemaining: 0.9, fiveHourRemaining: 0.149 }), "reserve");
  assert.equal(quota.classifyClaudeQuotaTier({ weeklyRemaining: Number.NaN, fiveHourRemaining: 0.5 }), "unavailable");
  assert.equal(quota.classifyClaudeQuotaTier({ weeklyRemaining: 1.2, fiveHourRemaining: 0.5 }), "unavailable");
});

test("hasReviewableCodeChanges and decideLocalClaudeReview enforce full matrix", async () => {
  const { quota } = await loadModules();
  assert.equal(quota.hasReviewableCodeChanges(["docs/a.md", "design/b.html", "README.md", "CHANGELOG.md"]), false);
  assert.equal(quota.hasReviewableCodeChanges(["docs/a.md", "packages/cloud/src/x.ts"]), true);
  assert.equal(quota.hasReviewableCodeChanges(["scripts/ai-review.mjs"]), true);
  assert.equal(quota.hasReviewableCodeChanges(["formal/demo/Demo.tla"]), true);
  assert.equal(quota.hasReviewableCodeChanges([".github/workflows/verify.yml"]), true);

  const abundant = { ok: true, tier: "abundant", weeklyRemaining: 0.8, fiveHourRemaining: 0.8 };
  const conserve = { ok: true, tier: "conserve", weeklyRemaining: 0.25, fiveHourRemaining: 0.5 };
  const reserve = { ok: true, tier: "reserve", weeklyRemaining: 0.12, fiveHourRemaining: 0.8 };
  const unavail = { ok: false, tier: "unavailable", reason: "offline" };

  assert.equal(quota.decideLocalClaudeReview({ quota: abundant, isCloudDevbox: true }).reason, "cloud_devbox_deepseek_only");
  assert.equal(quota.decideLocalClaudeReview({ quota: abundant, isStitch: true }).reason, "stitch_territory_deepseek_only");
  assert.equal(quota.decideLocalClaudeReview({ quota: abundant, hasCodeChanges: false }).reason, "non_code_diff_skipped");
  assert.equal(quota.decideLocalClaudeReview({ quota: abundant, env: { WXTZ_LOCAL_CLAUDE_AUTO: "0" } }).reason, "disabled_by_flag_or_env");
  assert.equal(quota.decideLocalClaudeReview({ quota: unavail }).reason, "claude_quota_unavailable");
  assert.equal(quota.decideLocalClaudeReview({ quota: reserve, isHighRisk: true }).reason, "quota_reserve_floor_reached");

  const cLow = quota.decideLocalClaudeReview({ quota: conserve, isHighRisk: false });
  assert.equal(cLow.shouldRun, false);
  assert.equal(cLow.reason, "quota_conserve_low_risk_skipped");

  const cHigh = quota.decideLocalClaudeReview({ quota: conserve, isHighRisk: true });
  assert.equal(cHigh.shouldRun, true);
  assert.equal(cHigh.mode, "high-risk-only");
  assert.equal(cHigh.model, "claude-sonnet-5-5");
  assert.equal(cHigh.effort, "medium");

  const aCode = quota.decideLocalClaudeReview({ quota: abundant, isHighRisk: false });
  assert.equal(aCode.shouldRun, true);
  assert.equal(aCode.mode, "full");
  assert.equal(aCode.model, "claude-sonnet-5-5");
  assert.equal(aCode.effort, "medium");
});

test("receipt quotaScope=high-risk-chunks is tamper-evident and rejected by strict isGenuineClaudePassReceipt", async () => {
  const { receipt } = await loadModules();
  const repoDir = initTempRepo();
  try {
    const baseSha = runGit(repoDir, ["rev-parse", "HEAD"]);
    writeFile(repoDir, "packages/cloud/src/services/a.ts", "export const a = 1;\n");
    runGit(repoDir, ["add", "packages/cloud/src/services/a.ts"]);
    runGit(repoDir, ["commit", "-m", "feat: add a"]);
    const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    const { receipt: saved, archivePath } = receipt.writeArchivedCommitAiReviewReceipt(
      repoDir,
      {
        status: "pass",
        blockers: [],
        warnings: [],
        meta: {
          reviewerVendor: "anthropic",
          reviewerModel: "claude-sonnet-5-5",
          effort: "medium",
          chunkCount: 1,
          truncatedBytes: 0,
          quotaScope: "high-risk-chunks",
        },
      },
      { headCommit: headSha, baseRef: "origin/main", baseCommit: baseSha },
    );

    assert.equal(saved.quotaScope, "high-risk-chunks");
    assert.equal(receipt.isGenuineClaudePassReceipt(saved), false);
    assert.equal(receipt.isGenuineClaudePassReceipt(saved, { allowHighRiskOnly: true }), true);

    const validEval = receipt.evaluateAiReviewReceiptForCommit(repoDir, { headCommit: headSha, baseCommit: baseSha });
    assert.equal(validEval.ok, true);
    assert.equal(validEval.receipt.quotaScope, "high-risk-chunks");

    const tampered = JSON.parse(fs.readFileSync(archivePath, "utf8"));
    delete tampered.quotaScope;
    fs.writeFileSync(archivePath, JSON.stringify(tampered, null, 2), "utf8");
    const wtReceiptPath = receipt.getAiReviewReceiptPath(repoDir);
    if (fs.existsSync(wtReceiptPath)) fs.unlinkSync(wtReceiptPath);

    const tamperedEval = receipt.evaluateAiReviewReceiptForCommit(repoDir, { headCommit: headSha, baseCommit: baseSha });
    assert.equal(tamperedEval.ok, false);
    assert.equal(tamperedEval.status, "stale");
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("ai-review.mjs --quota-auto sends only high-risk chunks in conserve tier and skips in reserve tier", () => {
  const repoDir = initTempRepo();
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-quota-bin-"));
  try {
    writeFile(repoDir, "docs/notes.md", `${"d".repeat(260)}\n`);
    writeFile(repoDir, "packages/cloud/src/services/ledger.ts", `export const ledger = "${"x".repeat(260)}";\n`);

    const conserveLog = path.join(binDir, "conserve.jsonl");
    const conserveAgy = makeFakeQuotaAgy(binDir, { weekly: 0.25, fiveHour: 0.5, logPath: conserveLog });
    const conserveRun = spawnSync(
      process.execPath,
      [AI_REVIEW_SCRIPT, "--quota-auto", "--agy-bin", conserveAgy, "--max-diff-bytes", "520", "--json"],
      { cwd: repoDir, encoding: "utf8" },
    );
    assert.equal(conserveRun.status, 0, conserveRun.stderr || conserveRun.stdout);
    const conserveVerdict = JSON.parse(conserveRun.stdout);
    assert.equal(conserveVerdict.status, "pass");
    assert.equal(conserveVerdict.meta.quotaScope, "high-risk-chunks");
    assert.equal(conserveVerdict.meta.chunkCount, 1);

    const calls = fs.readFileSync(conserveLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, "claude-sonnet-5-5");
    assert.equal(calls[0].effort, "medium");
    assert.match(calls[0].prompt, /packages\/cloud\/src\/services\/ledger\.ts/);
    assert.doesNotMatch(calls[0].prompt, /docs\/notes\.md/);

    const reserveLog = path.join(binDir, "reserve.jsonl");
    const reserveAgy = makeFakeQuotaAgy(binDir, { weekly: 0.12, fiveHour: 0.8, logPath: reserveLog });
    const reserveRun = spawnSync(
      process.execPath,
      [AI_REVIEW_SCRIPT, "--quota-auto", "--agy-bin", reserveAgy, "--max-diff-bytes", "520", "--json"],
      { cwd: repoDir, encoding: "utf8" },
    );
    assert.equal(reserveRun.status, 0, reserveRun.stderr || reserveRun.stdout);
    const reserveVerdict = JSON.parse(reserveRun.stdout);
    assert.equal(reserveVerdict.status, "skipped");
    assert.equal(reserveVerdict.reason, "quota_reserve_floor_reached");
    assert.equal(fs.existsSync(reserveLog), false);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

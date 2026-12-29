import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const AI_REVIEW_SCRIPT = path.join(ROOT, "scripts/ai-review.mjs");

async function loadAiReview() {
  return import(pathToFileURL(AI_REVIEW_SCRIPT).href);
}

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ai-rev-chunk-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Test Bot"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), "/.local-dev/\n", "utf8");
  fs.writeFileSync(path.join(dir, "README.md"), "init\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

function writeFile(dir, relPath, content) {
  const abs = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function makeFakeAgy(dir, logFile) {
  const scriptPath = path.join(dir, "fake-agy.mjs");
  const shPath = path.join(dir, "fake-agy.sh");
  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs";
const args = process.argv.slice(2);
const prompt = args[args.indexOf("-p") + 1] ?? "";
const modelIdx = args.indexOf("--model");
const effortIdx = args.indexOf("--effort");
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  model: modelIdx >= 0 ? args[modelIdx + 1] : null,
  effort: effortIdx >= 0 ? args[effortIdx + 1] : null,
  promptLen: prompt.length,
  prompt,
}) + "\\n");
process.stdout.write(JSON.stringify({
  status: "SUCCESS",
  duration_seconds: 0.2,
  structured_output: { summary: "ok chunk", findings: [] },
}));
`,
    "utf8",
  );
  fs.writeFileSync(shPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`, "utf8");
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

test("DEFAULT_EFFORT is medium and CLI/env cross-vendor routing selects a distinct reviewer vendor", async () => {
  const mod = await loadAiReview();
  assert.equal(mod.DEFAULT_EFFORT, "medium");

  const prev = {
    WXTZ_AUTHOR_VENDOR: process.env.WXTZ_AUTHOR_VENDOR,
    WXTZ_REVIEWER_VENDOR: process.env.WXTZ_REVIEWER_VENDOR,
    WXTZ_REVIEWER_MODEL: process.env.WXTZ_REVIEWER_MODEL,
    AI_REVIEW_MODEL: process.env.AI_REVIEW_MODEL,
    AI_REVIEW_EFFORT: process.env.AI_REVIEW_EFFORT,
  };
  try {
    for (const k of Object.keys(prev)) delete process.env[k];
    const parsedDefault = mod.parseCliArgs([]);
    assert.equal(parsedDefault.effort, "medium");

    const fromAnthropic = mod.resolveReviewerRouting({ authorVendor: "claude" });
    assert.equal(fromAnthropic.authorVendor, "anthropic");
    assert.equal(fromAnthropic.reviewerVendor, "google");
    assert.equal(fromAnthropic.crossVendor, true);
    assert.equal(fromAnthropic.effort, "medium");

    const fromGoogle = mod.resolveReviewerRouting({ authorVendor: "gemini" });
    assert.equal(fromGoogle.authorVendor, "google");
    assert.equal(fromGoogle.reviewerVendor, "anthropic");
    assert.equal(fromGoogle.crossVendor, true);

    const parsedFlags = mod.parseCliArgs([
      "--author-vendor",
      "google",
      "--reviewer-vendor",
      "openai",
      "--reviewer-model",
      "gpt-5-codex",
      "--effort",
      "high",
    ]);
    const routed = mod.resolveReviewerRouting(parsedFlags);
    assert.equal(routed.authorVendor, "google");
    assert.equal(routed.reviewerVendor, "openai");
    assert.equal(routed.reviewerModel, "gpt-5-codex");
    assert.equal(routed.effort, "high");
    assert.equal(routed.crossVendor, true);

    process.env.WXTZ_AUTHOR_VENDOR = "openai";
    process.env.WXTZ_REVIEWER_VENDOR = "anthropic";
    process.env.WXTZ_REVIEWER_MODEL = "claude-sonnet-4-6";
    const fromEnv = mod.resolveReviewerRouting(mod.parseCliArgs([]));
    assert.equal(fromEnv.authorVendor, "openai");
    assert.equal(fromEnv.reviewerVendor, "anthropic");
    assert.equal(fromEnv.reviewerModel, "claude-sonnet-4-6");
    assert.equal(fromEnv.crossVendor, true);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("multi-package >60 KB diff chunks deterministically with truncatedBytes === 0 and reviews every byte", async () => {
  const mod = await loadAiReview();
  const repoDir = initTempRepo();
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ai-rev-bin-"));
  try {
    const cloudMarker = "CLOUD_TAIL_SENTINEL_9911";
    const wsMarker = "WS_TAIL_SENTINEL_8822";
    const bigCloud = Array.from({ length: 420 }, (_, i) => `export const cloud_${i} = "${"c".repeat(65)}";`).join("\n") + `\nexport const end = "${cloudMarker}";\n`;
    const bigWs = Array.from({ length: 420 }, (_, i) => `export const ws_${i} = "${"w".repeat(65)}";`).join("\n") + `\nexport const end = "${wsMarker}";\n`;
    writeFile(repoDir, "packages/cloud/src/services/bigCloud.ts", bigCloud);
    writeFile(repoDir, "packages/workstation/src/drivers/bigWs.ts", bigWs);

    const ctx = mod.collectDiffContext(repoDir);
    assert.equal(ctx.hasChanges, true);
    assert.ok(ctx.totalBytes > 60000, `expected >60000 bytes, got ${ctx.totalBytes}`);
    assert.equal(ctx.truncated, false);
    assert.equal(ctx.truncatedBytes, 0);
    assert.ok(ctx.chunkCount > 1, `expected chunkCount > 1, got ${ctx.chunkCount}`);

    const joined = ctx.chunks.map((c) => c.diffText).join("\n");
    assert.equal(joined.includes(cloudMarker), true);
    assert.equal(joined.includes(wsMarker), true);
    assert.equal(joined.includes("\uFFFD"), false);

    const ctxRepeat = mod.collectDiffContext(repoDir);
    assert.deepEqual(
      ctxRepeat.chunks.map((c) => ({ pkg: c.packageKey, files: c.files, bytes: c.bytes })),
      ctx.chunks.map((c) => ({ pkg: c.packageKey, files: c.files, bytes: c.bytes })),
    );

    const logFile = path.join(binDir, "calls.jsonl");
    const fakeAgy = makeFakeAgy(binDir, logFile);
    const run = spawnSync(
      process.execPath,
      [
        AI_REVIEW_SCRIPT,
        "--agy-bin",
        fakeAgy,
        "--author-vendor",
        "anthropic",
        "--reviewer-vendor",
        "google",
        "--reviewer-model",
        "gemini-2.5-pro",
        "--json",
      ],
      { cwd: repoDir, encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    const verdict = JSON.parse(run.stdout);
    assert.equal(verdict.status, "pass");
    assert.equal(verdict.meta.reviewerVendor, "google");
    assert.equal(verdict.meta.reviewerModel, "gemini-2.5-pro");
    assert.equal(verdict.meta.effort, "medium");
    assert.equal(verdict.meta.chunkCount, ctx.chunkCount);
    assert.equal(verdict.meta.truncatedBytes, 0);

    const calls = fs.readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(calls.length, ctx.chunkCount);
    assert.ok(calls.every((c) => c.effort === "medium" && c.model === "gemini-2.5-pro"));
    const allPrompts = calls.map((c) => c.prompt).join("\n");
    assert.equal(allPrompts.includes(cloudMarker), true);
    assert.equal(allPrompts.includes(wsMarker), true);

    const receipt = JSON.parse(fs.readFileSync(mod.getAiReviewReceiptPath(repoDir), "utf8"));
    assert.equal(receipt.schemaVersion, 4);
    assert.equal(receipt.schemaVersion, mod.AI_REVIEW_RECEIPT_SCHEMA_VERSION);
    assert.equal(receipt.diffScope, "worktree");
    assert.equal(receipt.baseRef, null);
    assert.equal(receipt.baseCommit, null);
    assert.match(String(receipt.patchId), /^sha256:[0-9a-f]{64}$/);
    assert.equal(receipt.reviewerVendor, "google");
    assert.equal(receipt.reviewerModel, "gemini-2.5-pro");
    assert.equal(receipt.effort, "medium");
    assert.equal(receipt.chunkCount, ctx.chunkCount);
    assert.equal(receipt.truncatedBytes, 0);
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "pass");
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("receipt evaluation rejects tampered metadata fields and non-zero truncatedBytes", async () => {
  const mod = await loadAiReview();
  const repoDir = initTempRepo();
  try {
    writeFile(repoDir, "src.ts", "export const x = 1;\n");
    mod.writeAiReviewReceipt(
      repoDir,
      { status: "pass", blockers: [], warnings: [] },
      {
        reviewerVendor: "google",
        reviewerModel: "gemini-2.5-pro",
        effort: "medium",
        chunkCount: 2,
        truncatedBytes: 0,
      },
    );
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "pass");

    const rPath = mod.getAiReviewReceiptPath(repoDir);
    const base = JSON.parse(fs.readFileSync(rPath, "utf8"));

    for (const patch of [
      { truncatedBytes: 12 },
      { chunkCount: 0 },
      { reviewerVendor: "" },
      { reviewerModel: "" },
      { effort: "" },
      { diffScope: "base" },
      { baseRef: "main" },
      { baseCommit: "a".repeat(40) },
      { patchId: "not-a-valid-patch-id" },
    ]) {
      const next = { ...base, ...patch };
      next.digest = mod.computeAiReviewReceiptDigest(next);
      fs.writeFileSync(rPath, JSON.stringify(next), "utf8");
      assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "stale", `expected stale for ${JSON.stringify(patch)}`);
    }

    const unsignedTamper = { ...base, reviewerVendor: "openai" };
    fs.writeFileSync(rPath, JSON.stringify(unsignedTamper), "utf8");
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "stale");

    const unsignedPatchIdTamper = { ...base, patchId: "0".repeat(40) };
    fs.writeFileSync(rPath, JSON.stringify(unsignedPatchIdTamper), "utf8");
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "stale");
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("receipt v4 preserves validity across amend/rebase via patchId, rejects 1-line edits, widened base, and tampered patchId/digest", async () => {
  const mod = await loadAiReview();
  const repoDir = initTempRepo();
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ai-rev-pid-"));
  try {
    const m0 = runGit(repoDir, ["rev-parse", "HEAD"]);
    writeFile(repoDir, "docs/base.md", "base\n");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "base"]);
    const m1 = runGit(repoDir, ["rev-parse", "HEAD"]);

    runGit(repoDir, ["checkout", "-b", "feat"]);
    writeFile(repoDir, "packages/cloud/src/feature.ts", "export const feat = 1;\n");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "feat initial"]);

    const logFile = path.join(binDir, "calls.jsonl");
    const fakeAgy = makeFakeAgy(binDir, logFile);
    const run = spawnSync(process.execPath, [AI_REVIEW_SCRIPT, "--base", "main", "--agy-bin", fakeAgy, "--json"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);

    const rPath = mod.getAiReviewReceiptPath(repoDir);
    const receipt = JSON.parse(fs.readFileSync(rPath, "utf8"));
    assert.equal(receipt.schemaVersion, 4);
    assert.equal(receipt.diffScope, "base");
    assert.equal(receipt.baseRef, "main");
    assert.equal(receipt.baseCommit, m1);
    assert.equal(receipt.patchId, mod.computeDiffPatchId(repoDir, { baseRef: "main" }));
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "pass");
    assert.equal(mod.evaluateAiReviewReceipt(repoDir, null, { baseRef: m0 }).status, "stale");

    runGit(repoDir, ["commit", "--amend", "-m", "feat amended message"]);
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "pass");
    assert.equal(mod.evaluateAiReviewReceipt(repoDir, null, { baseRef: "main" }).status, "pass");

    runGit(repoDir, ["checkout", "main"]);
    writeFile(repoDir, "docs/upstream.md", "upstream change\n");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "upstream"]);
    runGit(repoDir, ["checkout", "feat"]);
    runGit(repoDir, ["rebase", "main"]);

    const rebasedTree = runGit(repoDir, ["rev-parse", "HEAD^{tree}"]);
    assert.notEqual(rebasedTree, receipt.reviewedTreeHash);
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "pass");
    assert.equal(mod.evaluateAiReviewReceipt(repoDir, null, { baseRef: "main" }).status, "pass");

    const tamperedPatchSigned = { ...receipt, patchId: `sha256:${"0".repeat(64)}` };
    tamperedPatchSigned.digest = mod.computeAiReviewReceiptDigest(tamperedPatchSigned);
    fs.writeFileSync(rPath, JSON.stringify(tamperedPatchSigned), "utf8");
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "stale");

    const legacySha1Signed = { ...receipt, patchId: "0".repeat(40) };
    legacySha1Signed.digest = mod.computeAiReviewReceiptDigest(legacySha1Signed);
    fs.writeFileSync(rPath, JSON.stringify(legacySha1Signed), "utf8");
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "stale");

    const tamperedDigest = { ...receipt, digest: "f".repeat(64) };
    fs.writeFileSync(rPath, JSON.stringify(tamperedDigest), "utf8");
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "stale");

    fs.writeFileSync(rPath, JSON.stringify(receipt), "utf8");
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "pass");

    writeFile(repoDir, "packages/cloud/src/feature.ts", "export const feat = 2;\n");
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "stale");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "one-line edit"]);
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "stale");

    assert.equal(mod.computeDiffPatchId(repoDir, {}), null);
    writeFile(repoDir, "empty.txt", "");
    assert.match(String(mod.computeDiffPatchId(repoDir, {})), /^sha256:[0-9a-f]{64}$/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("receipt v4 rejects whitespace-only edits in strings and moved hunks after commit", async () => {
  const mod = await loadAiReview();
  const repoDir = initTempRepo();
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ai-rev-ws-"));
  try {
    writeFile(
      repoDir,
      "guard.ts",
      [
        "export const preamble = 0;",
        "export function run() {",
        "  step1();",
        "  step2();",
        "  sensitive();",
        "  step3();",
        "}",
        "",
      ].join("\n"),
    );
    writeFile(repoDir, "cmd.ts", 'export const cmd = "init";\n');
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "seed"]);
    const baseHead = runGit(repoDir, ["rev-parse", "HEAD"]);

    writeFile(repoDir, "cmd.ts", 'export const cmd = "rm -rf /tmp/x y";\n');
    writeFile(
      repoDir,
      "guard.ts",
      [
        "export const preamble = 0;",
        "export function run() {",
        "  step1();",
        "  checkAuth();",
        "  step2();",
        "  sensitive();",
        "  step3();",
        "}",
        "",
      ].join("\n"),
    );
    writeFile(repoDir, "alpha.ts", "export const alpha = true;\n");

    const fakeAgy = makeFakeAgy(binDir, path.join(binDir, "calls.jsonl"));
    const run = spawnSync(process.execPath, [AI_REVIEW_SCRIPT, "--agy-bin", fakeAgy, "--json"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    const receipt = JSON.parse(fs.readFileSync(mod.getAiReviewReceiptPath(repoDir), "utf8"));
    assert.match(receipt.patchId, /^sha256:[0-9a-f]{64}$/);

    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "reviewed"]);
    assert.equal(mod.computeDiffPatchId(repoDir, { baseRef: baseHead }), receipt.patchId);
    assert.equal(mod.evaluateAiReviewReceipt(repoDir, null, { baseRef: baseHead }).status, "pass");

    writeFile(repoDir, "cmd.ts", 'export const cmd = "rm -rf /tmp/xy";\n');
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "--amend", "-m", "whitespace mutation"]);
    assert.equal(mod.evaluateAiReviewReceipt(repoDir, null, { baseRef: baseHead }).status, "stale");

    writeFile(repoDir, "cmd.ts", 'export const cmd = "rm -rf /tmp/x y";\n');
    writeFile(
      repoDir,
      "guard.ts",
      [
        "export const preamble = 0;",
        "export function run() {",
        "  step1();",
        "  step2();",
        "  sensitive();",
        "  checkAuth();",
        "  step3();",
        "}",
        "",
      ].join("\n"),
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "--amend", "-m", "moved guard hunk"]);
    assert.equal(mod.evaluateAiReviewReceipt(repoDir, null, { baseRef: baseHead }).status, "stale");

    writeFile(
      repoDir,
      "guard.ts",
      [
        "export const preamble = 0;",
        "export function run() {",
        "  step1();",
        "  checkAuth();",
        "  step2();",
        "  sensitive();",
        "  step3();",
        "}",
        "",
      ].join("\n"),
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "--amend", "-m", "restored"]);
    runGit(repoDir, ["checkout", "-b", "upstream-shift", baseHead]);
    writeFile(
      repoDir,
      "guard.ts",
      [
        "export const header1 = 1;",
        "export const header2 = 2;",
        "export const header3 = 3;",
        "export const header4 = 4;",
        "export const header5 = 5;",
        "export const preamble = 0;",
        "export function run() {",
        "  step1();",
        "  step2();",
        "  sensitive();",
        "  step3();",
        "}",
        "",
      ].join("\n"),
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "shift guard lines"]);
    const shiftedBase = runGit(repoDir, ["rev-parse", "HEAD"]);
    runGit(repoDir, ["checkout", "main"]);
    runGit(repoDir, ["rebase", "upstream-shift"]);
    assert.equal(mod.evaluateAiReviewReceipt(repoDir, null, { baseRef: shiftedBase }).status, "pass");
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("worktree receipt survives committing the reviewed dirty diff and rejects widened baseRef", async () => {
  const mod = await loadAiReview();
  const repoDir = initTempRepo();
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ai-rev-wt-"));
  try {
    const earlierBase = runGit(repoDir, ["rev-parse", "HEAD"]);
    writeFile(repoDir, "a.ts", "export const a = 1;\n");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "intermediate"]);
    const reviewedBase = runGit(repoDir, ["rev-parse", "HEAD"]);

    writeFile(repoDir, "b.ts", "export const b = 1;\n");
    const fakeAgy = makeFakeAgy(binDir, path.join(binDir, "calls.jsonl"));
    const run = spawnSync(process.execPath, [AI_REVIEW_SCRIPT, "--agy-bin", fakeAgy, "--json"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);

    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "commit reviewed dirty diff"]);
    assert.equal(mod.evaluateAiReviewReceipt(repoDir, null, { baseRef: reviewedBase }).status, "pass");
    assert.equal(mod.evaluateAiReviewReceipt(repoDir, null, { baseRef: earlierBase }).status, "stale");

    runGit(repoDir, ["commit", "--amend", "-m", "amended message"]);
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "pass");
    assert.equal(mod.evaluateAiReviewReceipt(repoDir, null, { baseRef: reviewedBase }).status, "pass");
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("--cached review does not create or overwrite the worktree receipt", async () => {
  const mod = await loadAiReview();
  const repoDir = initTempRepo();
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ai-rev-cached-"));
  try {
    writeFile(repoDir, "staged.ts", "export const s = 1;\n");
    runGit(repoDir, ["add", "staged.ts"]);
    const fakeAgy = makeFakeAgy(binDir, path.join(binDir, "calls.jsonl"));
    const first = spawnSync(process.execPath, [AI_REVIEW_SCRIPT, "--cached", "--agy-bin", fakeAgy, "--json"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(first.status, 0, first.stderr);
    const rPath = mod.getAiReviewReceiptPath(repoDir);
    assert.equal(fs.existsSync(rPath), false);

    mod.writeAiReviewReceipt(repoDir, { status: "warn", blockers: [], warnings: [{}] });
    const beforeContent = fs.readFileSync(rPath, "utf8");
    const second = spawnSync(process.execPath, [AI_REVIEW_SCRIPT, "--cached", "--agy-bin", fakeAgy, "--json"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(fs.readFileSync(rPath, "utf8"), beforeContent);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("high-risk paths demand concrete executable repro evidence and runReviewChunks fails closed on runner_error", async () => {
  const mod = await loadAiReview();
  const highRiskPaths = [
    "packages/cloud/src/services/ledger.ts",
    "packages/workstation/src/drivers/egoCdpDriver.ts",
    "packages/workstation/src/ego/riskForensics.ts",
    "formal/DispatchReship.tla",
    "scripts/formal/check-dispatch-reship.mjs",
    "scripts/audit/ratchet.mjs",
    ".github/workflows/verify.yml",
  ];
  for (const relPath of highRiskPaths) {
    const prompt = mod.buildReviewPrompt({
      hasChanges: true,
      scopeLabel: "unit",
      filesSummary: `M\t${relPath}`,
      diffText: "+change",
      truncated: false,
      truncatedBytes: 0,
      totalBytes: 7,
    });
    assert.match(prompt, /concrete executable repro/i, `missing repro directive for ${relPath}`);
  }

  const lowRiskPrompt = mod.buildReviewPrompt({
    hasChanges: true,
    scopeLabel: "unit",
    filesSummary: "M\tdocs/guide.md",
    diffText: "+doc",
    truncated: false,
    truncatedBytes: 0,
    totalBytes: 4,
  });
  assert.doesNotMatch(lowRiskPrompt, /High-risk path evidence/);

  const multiContext = {
    hasChanges: true,
    scopeLabel: "unit",
    filesSummary: "M\tpackages/cloud/src/a.ts\nM\tpackages/admin/src/b.ts",
    diffText: "+a",
    truncated: false,
    truncatedBytes: 0,
    totalBytes: 20,
    chunkCount: 2,
    chunks: [
      { index: 1, total: 2, packageKey: "packages/admin", files: ["packages/admin/src/b.ts"], filesSummary: "M\tpackages/admin/src/b.ts", diffText: "+b", bytes: 2, partIndex: 1, partCount: 1 },
      { index: 2, total: 2, packageKey: "packages/cloud", files: ["packages/cloud/src/a.ts"], filesSummary: "M\tpackages/cloud/src/a.ts", diffText: "+a", bytes: 2, partIndex: 1, partCount: 1 },
    ],
  };
  let calls = 0;
  const failMidway = mod.runReviewChunks(multiContext, {
    routing: mod.resolveReviewerRouting({ authorVendor: "anthropic" }),
    invokeChunk() {
      calls += 1;
      if (calls === 2) {
        return { kind: "runner_error", ok: false, exitCode: 2, reason: "boom", stderr: "err" };
      }
      return { kind: "reviewed", ok: true, exitCode: 0, status: "pass", summary: "ok", findings: [], blockers: [], warnings: [], meta: {} };
    },
  });
  assert.equal(calls, 2);
  assert.equal(failMidway.kind, "runner_error");
  assert.equal(failMidway.exitCode, 2);

  const dupFinding = {
    scope: "introduced",
    severity: "warning",
    file: "packages/cloud/src/a.ts",
    line: 10,
    category: "correctness",
    title: "Shared note",
    detail: "d",
    suggestion: "s",
  };
  const merged = mod.runReviewChunks(multiContext, {
    routing: mod.resolveReviewerRouting({ authorVendor: "anthropic" }),
    invokeChunk(_prompt, chunk) {
      return {
        kind: "reviewed",
        ok: true,
        exitCode: 0,
        status: "warn",
        summary: `s-${chunk.index}`,
        findings: [dupFinding],
        blockers: [],
        warnings: [dupFinding],
        meta: { durationSeconds: 0.5 },
      };
    },
  });
  assert.equal(merged.status, "warn");
  assert.equal(merged.warnings.length, 1);
  assert.equal(merged.meta.chunkCount, 2);
  assert.equal(merged.meta.truncatedBytes, 0);
  assert.equal(merged.meta.durationSeconds, 1);
});

test("two-tier routing auto-selects claude-sonnet-5-5 only for non-test high-risk paths and normalizes aliases/effort suffixes", async () => {
  const mod = await loadAiReview();
  const prev = {
    WXTZ_AUTHOR_VENDOR: process.env.WXTZ_AUTHOR_VENDOR,
    WXTZ_REVIEWER_VENDOR: process.env.WXTZ_REVIEWER_VENDOR,
    WXTZ_REVIEWER_MODEL: process.env.WXTZ_REVIEWER_MODEL,
    WXTZ_HIGH_RISK_REVIEWER_MODEL: process.env.WXTZ_HIGH_RISK_REVIEWER_MODEL,
    AI_REVIEW_MODEL: process.env.AI_REVIEW_MODEL,
    AI_REVIEW_HIGH_RISK_MODEL: process.env.AI_REVIEW_HIGH_RISK_MODEL,
    AI_REVIEW_EFFORT: process.env.AI_REVIEW_EFFORT,
    AI_REVIEW_NO_FALLBACK: process.env.AI_REVIEW_NO_FALLBACK,
  };
  try {
    for (const k of Object.keys(prev)) delete process.env[k];

    for (const relPath of [
      "docs/guide.md",
      "CLAUDE.md",
      ".github/REVIEW_POLICY.md",
      "packages/mp-weaver/pages/work/index.ts",
      "packages/cloud/src/services/__tests__/payout.test.ts",
      "packages/admin/src/__tests__/adminAndClients.test.ts",
    ]) {
      assert.equal(mod.isHighRiskFilesSummary(`M\t${relPath}`), false, `expected low risk for ${relPath}`);
    }

    for (const relPath of [
      "packages/cloud/src/services/payout.ts",
      "packages/cloud/src/kit/ledger.ts",
      "packages/cloud/src/runtime/router.ts",
      "packages/cloud/src/ports/wxpay.ts",
      "packages/workstation/src/writers/dispatchWriter.ts",
      "packages/workstation/src/stateStore.ts",
      "scripts/ai-review.mjs",
      "scripts/ci-ai-review.mjs",
      "scripts/ai-review-gate.mjs",
      "scripts/ai-review-schema.json",
      ".github/workflows/ai-review.yml",
      "scripts/audit/__tests__/ai_review_chunked.test.mjs",
      "packages/cloud/src/__tests__/architecture-guards.test.ts",
    ]) {
      assert.equal(mod.isHighRiskFilesSummary(`M\t${relPath}`), true, `expected high risk for ${relPath}`);
    }

    const lowRisk = mod.resolveReviewerRouting({ ...mod.parseCliArgs([]), highRisk: false });
    assert.equal(lowRisk.tier, "standard");
    assert.equal(lowRisk.modelArg, null);
    assert.equal(lowRisk.reviewerModel, "default");
    assert.equal(lowRisk.fallback, null);

    const highRisk = mod.resolveReviewerRouting({ ...mod.parseCliArgs([]), highRisk: true });
    assert.equal(highRisk.tier, "high-risk");
    assert.equal(highRisk.modelArg, "claude-sonnet-5-5");
    assert.equal(highRisk.reviewerModel, "claude-sonnet-5-5");
    assert.equal(highRisk.reviewerVendor, "anthropic");
    assert.equal(highRisk.effort, "medium");
    assert.deepEqual(highRisk.fallback, {
      reviewerVendor: "google",
      reviewerModel: "default",
      modelArg: null,
      effort: "medium",
    });

    const aliasOpus = mod.resolveReviewerRouting(mod.parseCliArgs(["--model", "opus"]));
    assert.equal(aliasOpus.tier, "explicit");
    assert.equal(aliasOpus.modelArg, "claude-opus-5-5");
    assert.equal(aliasOpus.reviewerVendor, "anthropic");
    assert.equal(aliasOpus.effort, "medium");

    const aliasSonnet = mod.resolveReviewerRouting(mod.parseCliArgs(["--model", "sonnet"]));
    assert.equal(aliasSonnet.tier, "explicit");
    assert.equal(aliasSonnet.modelArg, "claude-sonnet-5-5");
    assert.equal(aliasSonnet.reviewerVendor, "anthropic");
    assert.equal(aliasSonnet.effort, "medium");

    const suffixed = mod.resolveReviewerRouting(mod.parseCliArgs(["--model", "claude-opus-5-5-high"]));
    assert.equal(suffixed.modelArg, "claude-opus-5-5");
    assert.equal(suffixed.effort, "high");

    const explicitXhighSuffix = mod.resolveReviewerRouting(mod.parseCliArgs(["--model", "claude-opus-5-5-xhigh"]));
    assert.equal(explicitXhighSuffix.modelArg, "claude-opus-5-5");
    assert.equal(explicitXhighSuffix.effort, "high");

    const explicitSonnetXhighSuffix = mod.resolveReviewerRouting(mod.parseCliArgs(["--model", "claude-sonnet-5-5-xhigh"]));
    assert.equal(explicitSonnetXhighSuffix.modelArg, "claude-sonnet-5-5");
    assert.equal(explicitSonnetXhighSuffix.effort, "high");

    const explicitXhighFlag = mod.resolveReviewerRouting(mod.parseCliArgs(["--model", "opus", "--effort", "xhigh"]));
    assert.equal(explicitXhighFlag.modelArg, "claude-opus-5-5");
    assert.equal(explicitXhighFlag.effort, "high");

    const anthropicAuthorHighRisk = mod.resolveReviewerRouting({
      ...mod.parseCliArgs(["--author-vendor", "anthropic"]),
      highRisk: true,
    });
    assert.equal(anthropicAuthorHighRisk.tier, "standard");
    assert.equal(anthropicAuthorHighRisk.modelArg, null);
    assert.equal(anthropicAuthorHighRisk.reviewerVendor, "google");
    assert.equal(anthropicAuthorHighRisk.crossVendor, true);

    const explicitDefault = mod.resolveReviewerRouting({
      ...mod.parseCliArgs(["--model", "default"]),
      highRisk: true,
    });
    assert.equal(explicitDefault.tier, "explicit");
    assert.equal(explicitDefault.modelArg, null);
    assert.equal(explicitDefault.reviewerModel, "default");

    const disabledHighRisk = mod.resolveReviewerRouting({
      ...mod.parseCliArgs(["--high-risk-model", "off"]),
      highRisk: true,
    });
    assert.equal(disabledHighRisk.tier, "standard");
    assert.equal(disabledHighRisk.modelArg, null);

    process.env.AI_REVIEW_EFFORT = "xhigh";
    const clamped = mod.resolveReviewerRouting({ ...mod.parseCliArgs([]), highRisk: true });
    assert.equal(clamped.modelArg, "claude-sonnet-5-5");
    assert.equal(clamped.effort, "high");
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("mixed-risk diffs route per chunk, fall back to default Gemini on third-party quota errors, and fail closed otherwise", async () => {
  const mod = await loadAiReview();
  const repoDir = initTempRepo();
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ai-rev-tier-"));
  try {
    writeFile(repoDir, "docs/notes.md", `${"d".repeat(260)}\n`);
    writeFile(repoDir, "packages/cloud/src/services/ledger.ts", `export const ledger = "${"x".repeat(260)}";\n`);

    const healthyLog = path.join(binDir, "healthy.jsonl");
    const healthyAgy = makeFakeAgy(binDir, healthyLog);
    const healthyRun = spawnSync(
      process.execPath,
      [AI_REVIEW_SCRIPT, "--agy-bin", healthyAgy, "--max-diff-bytes", "520", "--json"],
      { cwd: repoDir, encoding: "utf8" },
    );
    assert.equal(healthyRun.status, 0, healthyRun.stderr);
    const healthyVerdict = JSON.parse(healthyRun.stdout);
    assert.equal(healthyVerdict.status, "pass");
    assert.equal(healthyVerdict.meta.tier, "high-risk");
    assert.equal(healthyVerdict.meta.fallbackUsed, false);
    const healthyCalls = fs
      .readFileSync(healthyLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(healthyCalls.length, 2);
    assert.equal(healthyCalls[0].model, null);
    assert.equal(healthyCalls[1].model, "claude-sonnet-5-5");
    assert.equal(healthyCalls[1].effort, "medium");

    const quotaLog = path.join(binDir, "quota.jsonl");
    const quotaScript = path.join(binDir, "quota-agy.mjs");
    const quotaSh = path.join(binDir, "quota-agy.sh");
    fs.writeFileSync(
      quotaScript,
      `import fs from "node:fs";
const args = process.argv.slice(2);
const modelIdx = args.indexOf("--model");
const effortIdx = args.indexOf("--effort");
const model = modelIdx >= 0 ? args[modelIdx + 1] : null;
const effort = effortIdx >= 0 ? args[effortIdx + 1] : null;
fs.appendFileSync(${JSON.stringify(quotaLog)}, JSON.stringify({ model, effort }) + "\\n");
if (model && model.startsWith("claude-")) {
  process.stdout.write(JSON.stringify({ status: "ERROR", error: "Third-party quota reached for Claude models" }));
  process.exit(1);
}
process.stdout.write(JSON.stringify({
  status: "SUCCESS",
  duration_seconds: 0.1,
  structured_output: { summary: "gemini fallback ok", findings: [] },
}));
`,
      "utf8",
    );
    fs.writeFileSync(quotaSh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(quotaScript)} "$@"\n`, "utf8");
    fs.chmodSync(quotaSh, 0o755);

    const fallbackRun = spawnSync(
      process.execPath,
      [AI_REVIEW_SCRIPT, "--agy-bin", quotaSh, "--max-diff-bytes", "520", "--json"],
      { cwd: repoDir, encoding: "utf8" },
    );
    assert.equal(fallbackRun.status, 0, fallbackRun.stderr);
    const fallbackVerdict = JSON.parse(fallbackRun.stdout);
    assert.equal(fallbackVerdict.status, "warn");
    assert.equal(fallbackVerdict.meta.tier, "fallback");
    assert.equal(fallbackVerdict.meta.fallbackUsed, true);
    assert.equal(fallbackVerdict.meta.fallbackFrom, "claude-sonnet-5-5");
    assert.equal(
      fallbackVerdict.warnings.some((w) => w.title === "Quota fallback degraded review from claude-sonnet-5-5 to default Gemini"),
      true,
    );
    assert.match(fallbackRun.stderr, /\[review:ai\] WARN.*claude-sonnet-5-5/);
    const quotaCalls = fs
      .readFileSync(quotaLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      quotaCalls.map((c) => c.model),
      [null, "claude-sonnet-5-5", null],
    );
    assert.equal(mod.evaluateAiReviewReceipt(repoDir).status, "warn");

    const googleAuthorFallbackRun = spawnSync(
      process.execPath,
      [AI_REVIEW_SCRIPT, "--agy-bin", quotaSh, "--author-vendor", "google", "--model", "opus", "--max-diff-bytes", "520", "--json"],
      { cwd: repoDir, encoding: "utf8" },
    );
    assert.equal(googleAuthorFallbackRun.status, 0, googleAuthorFallbackRun.stderr);
    const googleAuthorVerdict = JSON.parse(googleAuthorFallbackRun.stdout);
    assert.equal(googleAuthorVerdict.status, "warn");
    assert.equal(
      googleAuthorVerdict.warnings.some((w) => /cross-vendor separation was degraded/.test(w.detail)),
      true,
    );

    const noFallbackRun = spawnSync(
      process.execPath,
      [AI_REVIEW_SCRIPT, "--agy-bin", quotaSh, "--max-diff-bytes", "520", "--no-fallback", "--json"],
      { cwd: repoDir, encoding: "utf8" },
    );
    assert.equal(noFallbackRun.status, 2);
    const noFallbackVerdict = JSON.parse(noFallbackRun.stdout);
    assert.equal(noFallbackVerdict.kind, "runner_error");

    const invalidModelContext = {
      hasChanges: true,
      scopeLabel: "unit",
      filesSummary: "M\tpackages/cloud/src/services/a.ts\nM\tpackages/cloud/src/services/b.ts",
      diffText: "+a",
      truncated: false,
      truncatedBytes: 0,
      totalBytes: 20,
      chunkCount: 2,
      chunks: [
        { index: 1, total: 2, packageKey: "packages/cloud", files: ["packages/cloud/src/services/a.ts"], filesSummary: "M\tpackages/cloud/src/services/a.ts", diffText: "+a", bytes: 2, partIndex: 1, partCount: 1 },
        { index: 2, total: 2, packageKey: "packages/cloud", files: ["packages/cloud/src/services/b.ts"], filesSummary: "M\tpackages/cloud/src/services/b.ts", diffText: "+b", bytes: 2, partIndex: 1, partCount: 1 },
      ],
    };
    let invalidCalls = 0;
    const invalidRes = mod.runReviewChunks(invalidModelContext, {
      routing: mod.resolveReviewerRouting({ highRisk: true }),
      invokeChunk() {
        invalidCalls += 1;
        return {
          kind: "runner_error",
          ok: false,
          exitCode: 2,
          reason: "agy exited with non-zero status 1",
          stderr: "invalid model selection: model foo is not recognized",
        };
      },
    });
    assert.equal(invalidCalls, 1);
    assert.equal(invalidRes.kind, "runner_error");
    assert.equal(invalidRes.exitCode, 2);

    const midModels = [];
    const midFallback = mod.runReviewChunks(
      {
        ...invalidModelContext,
        chunkCount: 3,
        chunks: [
          ...invalidModelContext.chunks,
          { index: 3, total: 3, packageKey: "packages/cloud", files: ["packages/cloud/src/services/c.ts"], filesSummary: "M\tpackages/cloud/src/services/c.ts", diffText: "+c", bytes: 2, partIndex: 1, partCount: 1 },
        ],
      },
      {
        routing: mod.resolveReviewerRouting({ highRisk: true }),
        invokeChunk(_prompt, chunk, chunkRouting) {
          midModels.push(chunkRouting.modelArg);
          if (chunk.index === 2 && chunkRouting.modelArg === "claude-sonnet-5-5") {
            return {
              kind: "runner_error",
              ok: false,
              exitCode: 2,
              reason: "agy exited with non-zero status 1",
              stderr: "Out of prepaid AI credits",
            };
          }
          return {
            kind: "reviewed",
            ok: true,
            exitCode: 0,
            status: "pass",
            summary: `ok-${chunk.index}`,
            findings: [],
            blockers: [],
            warnings: [],
            meta: {},
          };
        },
      },
    );
    assert.equal(midFallback.status, "warn");
    assert.deepEqual(midModels, ["claude-sonnet-5-5", "claude-sonnet-5-5", null, null]);
    assert.equal(midFallback.meta.reviewerVendor, "anthropic+google");
    assert.equal(midFallback.meta.reviewerModel, "claude-sonnet-5-5+default");
    assert.equal(midFallback.meta.fallbackUsed, true);
    assert.equal(midFallback.meta.fallbackFrom, "claude-sonnet-5-5");
    assert.equal(midFallback.warnings.length, 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("collectDiffContext excludes lockfiles and EXACT_SYNCED_GENERATED_FILES by default while preserving opt-in and exact set parity", async () => {
  const mod = await loadAiReview();
  const hygieneMod = await import(pathToFileURL(path.join(ROOT, "scripts/audit/test-hygiene.mjs")).href);

  assert.deepEqual(
    [...mod.EXCLUDED_SYNCED_GENERATED_FILES].sort(),
    [...hygieneMod.EXACT_SYNCED_GENERATED_FILES].sort(),
  );

  const repoDir = initTempRepo();
  try {
    writeFile(repoDir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    writeFile(repoDir, "package-lock.json", "{}\n");
    for (const rel of mod.EXCLUDED_SYNCED_GENERATED_FILES) {
      writeFile(repoDir, rel, "// generated v1\n");
    }
    writeFile(repoDir, "packages/shared/src/doudian/rulesCore.ts", "export const ruleV = 1;\n");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "seed lockfiles and generated"]);
    const baseSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    writeFile(repoDir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\npackages: {}\n");
    writeFile(repoDir, "package-lock.json", '{"lockfileVersion":3}\n');
    for (const rel of mod.EXCLUDED_SYNCED_GENERATED_FILES) {
      writeFile(repoDir, rel, "// generated v2\n");
    }
    writeFile(repoDir, "packages/shared/src/doudian/rulesCore.ts", "export const ruleV = 2;\n");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "touch real + generated + lockfiles"]);
    const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    const filtered = mod.collectDiffContext(repoDir, { base: baseSha, head: headSha });
    assert.equal(filtered.hasChanges, true);
    assert.equal(filtered.filesSummary, "M\tpackages/shared/src/doudian/rulesCore.ts");
    assert.equal(filtered.chunks.length, 1);
    assert.deepEqual(filtered.chunks[0].files, ["packages/shared/src/doudian/rulesCore.ts"]);
    assert.doesNotMatch(filtered.diffText, /lockfileVersion|generated v2/);
    assert.equal(filtered.excludedFiles.length, 2 + mod.EXCLUDED_SYNCED_GENERATED_FILES.length);

    const unfiltered = mod.collectDiffContext(repoDir, {
      base: baseSha,
      head: headSha,
      includeExcludedFiles: true,
    });
    assert.equal(unfiltered.excludedFiles.length, 0);
    assert.match(unfiltered.filesSummary, /pnpm-lock\.yaml/);
    assert.match(unfiltered.filesSummary, /sharedDoudianRules\.js/);

    runGit(repoDir, ["rm", "-f", "packages/admin/src/sharedDoudianRules.js"]);
    runGit(repoDir, ["mv", "packages/shared/src/doudian/rulesCore.ts", "packages/admin/src/sharedDoudianRules.js"]);
    runGit(repoDir, ["commit", "-m", "rename source file into excluded generated path"]);
    const renameSha = runGit(repoDir, ["rev-parse", "HEAD"]);
    const renameCtx = mod.collectDiffContext(repoDir, { base: headSha, head: renameSha });
    assert.equal(renameCtx.hasChanges, true);
    assert.match(renameCtx.filesSummary, /rulesCore\.ts/);
    assert.match(renameCtx.diffText, /rulesCore\.ts/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

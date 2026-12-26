import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifyWorktreeComplexity,
  evaluateStopGuard,
  isGuardedGateOrConfigPath,
  isSubagentTranscript,
} from "../stop-complex-diff-guard.mjs";

const HOOK_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../stop-complex-diff-guard.mjs");

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-stop-guard-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("isSubagentTranscript parses >4KB line-1 SYSTEM_MESSAGE (including multi-byte UTF-8 across 4096 boundary)", () => {
  withTempDir((dir) => {
    const file = path.join(dir, "subagent-large.jsonl");
    const line1 = JSON.stringify({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: `织${"甲".repeat(2500)}-${"x".repeat(2000)}`,
    });
    assert.ok(Buffer.byteLength(line1, "utf8") > 8192);
    fs.writeFileSync(file, `${line1}\n{"source":"USER","type":"USER_MESSAGE"}\n`, "utf8");
    assert.equal(isSubagentTranscript(file), true);
  });
});

test("isSubagentTranscript returns false for >4KB non-SYSTEM line-1, empty files, and >512KB unterminated lines", () => {
  withTempDir((dir) => {
    const nonSystem = path.join(dir, "user-large.jsonl");
    const userLine = JSON.stringify({
      step_index: 0,
      source: "USER",
      type: "USER_MESSAGE",
      content: "y".repeat(6000),
    });
    assert.ok(Buffer.byteLength(userLine, "utf8") > 4096);
    fs.writeFileSync(nonSystem, `${userLine}\n`, "utf8");
    assert.equal(isSubagentTranscript(nonSystem), false);

    const empty = path.join(dir, "empty.jsonl");
    fs.writeFileSync(empty, "", "utf8");
    assert.equal(isSubagentTranscript(empty), false);

    const oversized = path.join(dir, "oversized.jsonl");
    const hugeLine = JSON.stringify({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: "z".repeat(520 * 1024),
    });
    fs.writeFileSync(oversized, `${hugeLine}\n`, "utf8");
    assert.equal(isSubagentTranscript(oversized), false);
  });
});

test("isSubagentTranscript parses single-line SYSTEM_MESSAGE without trailing newline", () => {
  withTempDir((dir) => {
    const noNewline = path.join(dir, "single.jsonl");
    const line = JSON.stringify({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: "a".repeat(5000),
    });
    fs.writeFileSync(noNewline, line, "utf8");
    assert.equal(isSubagentTranscript(noNewline), true);
  });
});

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeRepoFile(dir, relPath, content) {
  const abs = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function initTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-stop-guard-repo-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Test Bot"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  writeRepoFile(dir, ".oxlintrc.json", '{"rules":{}}\n');
  writeRepoFile(dir, "scripts/audit/ratchet-baseline.json", '{"defaultMaxFileLines":1200}\n');
  writeRepoFile(dir, ".github/workflows/verify.yml", "name: Verify\n");
  writeRepoFile(dir, ".agents/hooks.json", "{}\n");
  writeRepoFile(dir, "docs/notes.md", "hello\n");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

test("isGuardedGateOrConfigPath matches protected gate, CI, hook, rule, skill, and config paths", () => {
  const mustMatch = [
    ".oxlintrc.json",
    "tsconfig.json",
    "tsconfig.base.json",
    "packages/cloud/tsconfig.json",
    "package.json",
    "AGENTS.md",
    "CLAUDE.md",
    "cloudbaserc.json",
    "cloudbaserc.prod.json",
    ".github/workflows/verify.yml",
    ".github/workflows/ai-review.yml",
    ".github/CODEOWNERS",
    ".github/REVIEW_POLICY.md",
    ".githooks/pre-commit",
    ".agents/hooks.json",
    ".agents/rules/design-copy-rules.md",
    ".agents/skills/verify-wxtz/SKILL.md",
    "scripts/ai-review.mjs",
    "scripts/ci-ai-review.mjs",
    "scripts/ai-review-gate.mjs",
    "scripts/ai-review-schema.json",
    "scripts/audit/ratchet-baseline.json",
  ];
  for (const rel of mustMatch) {
    assert.equal(isGuardedGateOrConfigPath(rel), true, `expected guarded: ${rel}`);
  }

  const mustNotMatch = [
    "",
    "docs/guide.md",
    "README.md",
    "design/index.html",
    "packages/cloud/src/index.ts",
  ];
  for (const rel of mustNotMatch) {
    assert.equal(isGuardedGateOrConfigPath(rel), false, `expected unguarded: ${rel}`);
  }
});

test("classifyWorktreeComplexity flags 1-line edits to guarded gate/config files as isComplex", () => {
  const targets = [
    [".oxlintrc.json", '{"rules":{"no-console":"off"}}\n'],
    ["scripts/audit/ratchet-baseline.json", '{"defaultMaxFileLines":1300}\n'],
    [".github/workflows/verify.yml", "name: Verify Changed\n"],
    [".agents/hooks.json", '{"a":1}\n'],
  ];

  for (const [relPath, nextContent] of targets) {
    const dir = initTempGitRepo();
    try {
      writeRepoFile(dir, relPath, nextContent);
      const res = classifyWorktreeComplexity(dir);
      assert.equal(res.isComplex, true, `expected isComplex for 1-line edit to ${relPath}`);
      assert.equal(res.guardedConfigFiles, 1);
      assert.ok(res.sampleFiles.includes(relPath));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const docDir = initTempGitRepo();
  try {
    writeRepoFile(docDir, "docs/notes.md", "updated\n");
    const docRes = classifyWorktreeComplexity(docDir);
    assert.equal(docRes.isComplex, false);
    assert.equal(docRes.guardedConfigFiles, 0);

    writeRepoFile(docDir, ".github/CODEOWNERS", ".oxlintrc.json @ookiisparrow\n");
    const untrackedRes = classifyWorktreeComplexity(docDir);
    assert.equal(untrackedRes.isComplex, true);
    assert.equal(untrackedRes.guardedConfigFiles, 1);
    assert.ok(untrackedRes.sampleFiles.includes(".github/CODEOWNERS"));
  } finally {
    fs.rmSync(docDir, { recursive: true, force: true });
  }
});

test("stop-complex-diff-guard fails closed on malformed non-empty stdin and allows empty stdin", () => {
  const emptyRes = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: "",
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  assert.equal(emptyRes.status, 0);
  assert.deepEqual(JSON.parse(emptyRes.stdout.trim()), { decision: "allow" });

  const badRes = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: "{not valid json",
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  assert.equal(badRes.status, 0);
  const parsed = JSON.parse(badRes.stdout.trim());
  assert.equal(parsed.decision, "continue");
  assert.match(String(parsed.reason), /fail-closed/);
  assert.match(badRes.stderr, /fail-closed/);
});

test("evaluateStopGuard passes baseRef only when turn created a new commit", () => {
  const seenCalls = [];
  const startHead = "a".repeat(40);
  const nextHead = "b".repeat(40);

  const committedRes = evaluateStopGuard("/tmp/fake", {
    turnSnapshot: { startHead, startTreeHash: "1".repeat(40) },
    verifyEvaluator: () => ({
      status: "valid_clean",
      currentState: { ok: true, commit: nextHead, worktreeTreeHash: "2".repeat(40), worktreeClean: true },
    }),
    complexityClassifier: () => ({
      isComplex: true,
      prodCodeFiles: 1,
      prodCodeChurn: 10,
      touchedPackages: 1,
      guardedConfigFiles: 0,
      sampleFiles: ["packages/cloud/src/a.ts"],
    }),
    reviewEvaluator: (...args) => {
      seenCalls.push(args);
      return { status: "pass" };
    },
  });
  assert.equal(committedRes.decision, "allow");
  assert.equal(seenCalls.length, 1);
  assert.deepEqual(seenCalls[0]?.[2], { baseRef: startHead });

  seenCalls.length = 0;
  const dirtyRes = evaluateStopGuard("/tmp/fake", {
    turnSnapshot: { startHead, startTreeHash: "1".repeat(40) },
    verifyEvaluator: () => ({
      status: "valid_dirty_uncommitted",
      currentState: { ok: true, commit: startHead, worktreeTreeHash: "2".repeat(40), worktreeClean: false },
    }),
    complexityClassifier: () => ({
      isComplex: true,
      prodCodeFiles: 1,
      prodCodeChurn: 10,
      touchedPackages: 1,
      guardedConfigFiles: 0,
      sampleFiles: ["packages/cloud/src/a.ts"],
    }),
    reviewEvaluator: (...args) => {
      seenCalls.push(args);
      return { status: "pass" };
    },
  });
  assert.equal(dirtyRes.decision, "allow");
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0]?.length, 2);
});

test("evaluateStopGuard allows missing/stale local review when verify passes, and still blocks on verify fail or review block", () => {
  const complexClassifier = () => ({
    isComplex: true,
    prodCodeFiles: 2,
    prodCodeChurn: 20,
    touchedPackages: 1,
    guardedConfigFiles: 0,
    sampleFiles: ["packages/cloud/src/a.ts"],
  });
  const okVerify = () => ({
    status: "valid_clean",
    currentState: { ok: true, commit: "a".repeat(40), worktreeTreeHash: "1".repeat(40), worktreeClean: true },
  });

  assert.equal(
    evaluateStopGuard("/tmp/fake", {
      complexityClassifier: complexClassifier,
      verifyEvaluator: okVerify,
      reviewEvaluator: () => ({ status: "missing" }),
    }).decision,
    "allow",
  );
  assert.equal(
    evaluateStopGuard("/tmp/fake", {
      complexityClassifier: complexClassifier,
      verifyEvaluator: okVerify,
      reviewEvaluator: () => ({ status: "stale" }),
    }).decision,
    "allow",
  );

  const badVerify = evaluateStopGuard("/tmp/fake", {
    complexityClassifier: complexClassifier,
    verifyEvaluator: () => ({ status: "missing", currentState: { ok: true } }),
    reviewEvaluator: () => ({ status: "missing" }),
  });
  assert.equal(badVerify.decision, "continue");
  assert.match(badVerify.reason ?? "", /npm run verify/);
  assert.doesNotMatch(badVerify.reason ?? "", /npm run review:ai/);

  const localBlock = evaluateStopGuard("/tmp/fake", {
    complexityClassifier: complexClassifier,
    verifyEvaluator: okVerify,
    reviewEvaluator: () => ({ status: "block", receipt: { blockerCount: 2 } }),
  });
  assert.equal(localBlock.decision, "continue");
  assert.match(localBlock.reason ?? "", /2 个 blocker/);
});

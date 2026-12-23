import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const GATE_SCRIPT = path.join(ROOT, "scripts/ai-review-gate.mjs");
const AI_REVIEW_SCRIPT = path.join(ROOT, "scripts/ai-review.mjs");

async function loadModules() {
  const gateMod = await import(pathToFileURL(GATE_SCRIPT).href);
  const reviewMod = await import(pathToFileURL(AI_REVIEW_SCRIPT).href);
  return { gateMod, reviewMod };
}

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ai-rev-gate-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Test Bot"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "init\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

function baseFinding(overrides = {}) {
  return {
    scope: "introduced",
    severity: "blocker",
    file: "packages/cloud/src/services/ledger.ts",
    line: 10,
    category: "correctness",
    title: "Sample finding",
    detail: "Concrete defect detail.",
    suggestion: "Fix the defect.",
    ...overrides,
  };
}

test("applyAiReviewGate downgrades only preexisting blockers and retains all introduced blockers", async () => {
  const { gateMod } = await loadModules();

  const preexisting = gateMod.applyAiReviewGate([
    baseFinding({ scope: "preexisting", severity: "blocker", title: "Old bug" }),
  ]);
  assert.equal(preexisting.status, "warn");
  assert.equal(preexisting.ok, true);
  assert.equal(preexisting.exitCode, 0);
  assert.equal(preexisting.blockers.length, 0);
  assert.equal(preexisting.warnings.length, 1);
  assert.equal(preexisting.downgradedCount, 1);
  assert.equal(preexisting.findings[0].severity, "warning");
  assert.equal(preexisting.findings[0].originalSeverity, "blocker");
  assert.equal(preexisting.findings[0].downgradeReason, "preexisting_scope");

  const idempotent = gateMod.applyAiReviewGate(preexisting.findings);
  assert.equal(idempotent.downgradedCount, 1);
  assert.equal(idempotent.warnings.length, 1);
  assert.equal(idempotent.findings[0].downgradeReason, "preexisting_scope");

  const truePositives = [
    baseFinding({
      scope: "introduced",
      category: "test-or-docs",
      file: "packages/cloud/src/__tests__/architecture-guards.test.ts",
      title: "Weakened guard regex",
    }),
    baseFinding({
      scope: "introduced",
      category: "other",
      file: "scripts/build-cloud.mjs",
      title: "Broken cloud bundle export",
    }),
    baseFinding({
      scope: "introduced",
      category: "ux-copy",
      file: "packages/mp-buyer/pages/order/index.ts",
      title: "Buyer double-blind leak",
    }),
    baseFinding({
      scope: "introduced",
      category: "correctness",
      file: "packages/cloud/src/services/logisticsSync.ts",
      title: "Untouched caller broken by schema change",
    }),
  ];
  const retained = gateMod.applyAiReviewGate(truePositives, {
    changedFiles: new Set(["packages/cloud/src/services/schemas.ts"]),
  });
  assert.equal(retained.status, "block");
  assert.equal(retained.ok, false);
  assert.equal(retained.exitCode, 1);
  assert.equal(retained.blockers.length, 4);
  assert.equal(retained.downgradedCount, 0);
  assert.equal(retained.outsideDiffFileCount, 4);
  assert.equal(retained.findings.every((f) => f.severity === "blocker" && f.outsideDiffFile === true), true);
});

test("evaluateAiReviewOutput and gate CLI fail closed on missing or invalid scope", async () => {
  const { reviewMod } = await loadModules();

  const missingScope = baseFinding();
  delete missingScope.scope;

  for (const badItem of [missingScope, baseFinding({ scope: "maybe" })]) {
    const res = reviewMod.evaluateAiReviewOutput({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        status: "SUCCESS",
        structured_output: { summary: "bad scope", findings: [badItem] },
      }),
    });
    assert.equal(res.kind, "runner_error");
    assert.equal(res.exitCode, 2);
    assert.match(res.reason, /scope invalid/i);

    const cliRes = spawnSync(process.execPath, [GATE_SCRIPT, "-", "--json"], {
      input: JSON.stringify({ findings: [badItem] }),
      encoding: "utf8",
    });
    assert.equal(cliRes.status, 2);
    assert.match(cliRes.stderr, /scope invalid/i);
  }
});

test("ai-review-gate CLI supports file input, stdin, and --base outside-diff tagging without downgrading", () => {
  const repoDir = initTempRepo();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ai-rev-gate-cli-"));
  try {
    runGit(repoDir, ["checkout", "-b", "feat"]);
    fs.writeFileSync(path.join(repoDir, "changed.ts"), "export const v = 1;\n", "utf8");
    runGit(repoDir, ["add", "changed.ts"]);
    runGit(repoDir, ["commit", "-m", "feat"]);

    const jsonFile = path.join(tmpDir, "findings.json");
    fs.writeFileSync(
      jsonFile,
      JSON.stringify({
        findings: [
          baseFinding({ scope: "preexisting", severity: "blocker", file: "changed.ts", title: "Old debt" }),
          baseFinding({ scope: "introduced", severity: "blocker", file: "untouched.ts", title: "Broken caller" }),
        ],
      }),
      "utf8",
    );

    const fileRun = spawnSync(process.execPath, [GATE_SCRIPT, jsonFile, "--base", "main", "--json"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(fileRun.status, 1, fileRun.stderr);
    const parsed = JSON.parse(fileRun.stdout);
    assert.equal(parsed.status, "block");
    assert.equal(parsed.downgradedCount, 1);
    assert.equal(parsed.outsideDiffFileCount, 1);
    assert.equal(parsed.findings[0].severity, "warning");
    assert.equal(parsed.findings[0].outsideDiffFile, undefined);
    assert.equal(parsed.findings[1].severity, "blocker");
    assert.equal(parsed.findings[1].outsideDiffFile, true);

    const stdinRun = spawnSync(process.execPath, [GATE_SCRIPT, "-", "--base=main"], {
      cwd: repoDir,
      input: JSON.stringify([baseFinding({ scope: "preexisting", severity: "blocker", file: "old.ts", title: "Debt" })]),
      encoding: "utf8",
    });
    assert.equal(stdinRun.status, 0, stdinRun.stderr);
    assert.match(stdinRun.stdout, /downgraded from BLOCKER: preexisting_scope/);
    assert.match(stdinRun.stdout, /\[outside-diff-file\]/);

    const badBase = spawnSync(process.execPath, [GATE_SCRIPT, "-", "--base=--evil"], {
      cwd: repoDir,
      input: "[]",
      encoding: "utf8",
    });
    assert.equal(badBase.status, 2);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("collectUntrackedContext emits @@ hunk headers for non-empty files and none for empty files", async () => {
  const { reviewMod } = await loadModules();
  const repoDir = initTempRepo();
  try {
    fs.writeFileSync(path.join(repoDir, "non-empty.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "empty.txt"), "", "utf8");

    const ctx = reviewMod.collectDiffContext(repoDir);
    const nonEmptyEntry = ctx.chunks.map((c) => c.diffText).join("\n");
    assert.match(nonEmptyEntry, /diff --git a\/non-empty\.ts b\/non-empty\.ts\nnew file mode 100644\n--- \/dev\/null\n\+\+\+ b\/non-empty\.ts\n@@ -0,0 \+1,2 @@\n\+export const a = 1;\n\+export const b = 2;/);
    assert.match(nonEmptyEntry, /diff --git a\/empty\.txt b\/empty\.txt\nnew file mode 100644\n--- \/dev\/null\n\+\+\+ b\/empty\.txt\n/);
    assert.doesNotMatch(nonEmptyEntry, /\+\+\+ b\/empty\.txt\n(?:@@|\+)/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("buildReviewPrompt includes convergence goal, preexisting warning rule, and routes boundary note", async () => {
  const { reviewMod } = await loadModules();
  const prompt = reviewMod.buildReviewPrompt({
    hasChanges: true,
    scopeLabel: "unit",
    filesSummary: "M\tpackages/cloud/src/services/orders.ts",
    diffText: "+export const x = 1;",
    truncated: false,
    truncatedBytes: 0,
    totalBytes: 20,
  });
  assert.match(prompt, /findings: \[\]/);
  assert.match(prompt, /preexisting/);
  assert.match(prompt, /packages\/cloud\/src\/routes\/\*\.ts/);
  assert.match(prompt, /kit\/parse\.ts/);
});

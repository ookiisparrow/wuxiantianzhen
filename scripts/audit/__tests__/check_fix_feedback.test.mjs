import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkFixFeedback } from "../../check-fix-feedback.mjs";
import { isFixPrTitle } from "../../check-pr-metadata.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function runGit(cwd, args) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-fixfb-test-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Fix Feedback Test"]);
  runGit(dir, ["config", "user.email", "fixfb@example.com"]);
  fs.mkdirSync(path.join(dir, "packages/shared/src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "packages/shared/package.json"),
    JSON.stringify({ name: "@wxtz/shared", type: "module", main: "src/math.mjs" }, null, 2),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "packages/shared/src/math.mjs"),
    "export function add(a, b) { return a - b; }\n",
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "README.md"), "# demo\n", "utf8");
  fs.mkdirSync(path.join(dir, "node_modules/@wxtz"), { recursive: true });
  fs.symlinkSync("../../packages/shared", path.join(dir, "node_modules/@wxtz/shared"), "dir");
  runGit(dir, ["add", "packages/shared", "README.md"]);
  runGit(dir, ["commit", "-m", "chore: initial buggy code"]);
  const baseSha = runGit(dir, ["rev-parse", "HEAD"]);
  return { dir, baseSha };
}

test("check-fix-feedback skips non-fix PR titles and rejects unknown CLI flags", () => {
  assert.equal(isFixPrTitle("fix: bug"), true);
  assert.equal(isFixPrTitle("fix(cloud): handle null"), true);
  assert.equal(isFixPrTitle("fix!: breaking fix"), true);
  assert.equal(isFixPrTitle("feat(cloud): new api"), false);
  assert.equal(isFixPrTitle("docs: update readme"), false);

  const nonFix = checkFixFeedback({ repoRoot: ROOT, title: "feat(scripts): add tool" });
  assert.equal(nonFix.ok, true);
  assert.equal(nonFix.skipped, true);

  const badCli = spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts/check-fix-feedback.mjs"), "--bogus-flag"],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.notEqual(badCli.status, 0);
});

test("check-fix-feedback rejects fix PR with zero changed test files", () => {
  const { dir, baseSha } = initTempGitRepo();
  try {
    fs.writeFileSync(
      path.join(dir, "packages/shared/src/math.mjs"),
      "export function add(a, b) { return a + b; }\n",
      "utf8",
    );
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-m", "fix: add without test"]);

    const res = checkFixFeedback({ repoRoot: dir, title: "fix(shared): fix add", explicitBase: baseSha, env: {} });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("0 test files")), res.errors.join("; "));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check-fix-feedback rejects fake regression test that passes on both base and HEAD", () => {
  const { dir, baseSha } = initTempGitRepo();
  try {
    fs.writeFileSync(
      path.join(dir, "packages/shared/src/math.mjs"),
      "export function add(a, b) { return a + b; }\n",
      "utf8",
    );
    fs.mkdirSync(path.join(dir, "packages/shared/src/__tests__"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "packages/shared/src/__tests__/math.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("fake", () => { assert.equal(1, 1); });\n',
      "utf8",
    );
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-m", "fix: fake regression test"]);

    const res = checkFixFeedback({ repoRoot: dir, title: "fix(shared): fix add", explicitBase: baseSha, env: {} });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("PASSED on old base code")), res.errors.join("; "));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check-fix-feedback passes when regression test imports @wxtz/shared, fails on base, and passes on HEAD", () => {
  const { dir, baseSha } = initTempGitRepo();
  try {
    fs.writeFileSync(
      path.join(dir, "packages/shared/src/math.mjs"),
      "export function add(a, b) { return a + b; }\n",
      "utf8",
    );
    fs.mkdirSync(path.join(dir, "packages/shared/src/__tests__"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "packages/shared/src/__tests__/math.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "@wxtz/shared/src/math.mjs";\ntest("add returns sum", () => { assert.equal(add(2, 3), 5); });\n',
      "utf8",
    );
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-m", "fix: add returns sum"]);

    const res = checkFixFeedback({ repoRoot: dir, title: "fix(shared): fix add", explicitBase: baseSha, env: {} });
    assert.equal(res.ok, true, res.errors.join("; "));
    assert.deepEqual(res.redOnBaseFiles, ["packages/shared/src/__tests__/math.test.mjs"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check-fix-feedback fails when changed test fails on HEAD", () => {
  const { dir, baseSha } = initTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, "packages/shared/src/__tests__"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "packages/shared/src/__tests__/math.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "@wxtz/shared/src/math.mjs";\ntest("add returns sum", () => { assert.equal(add(2, 3), 5); });\n',
      "utf8",
    );
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-m", "fix: test still red on HEAD"]);

    const res = checkFixFeedback({ repoRoot: dir, title: "fix(shared): still broken", explicitBase: baseSha, env: {} });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("Test failed on HEAD")), res.errors.join("; "));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check-fix-feedback supports Python unittest files red-on-base / green-on-HEAD", () => {
  const { dir, baseSha } = initTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, "scripts/blueprint"), { recursive: true });
    fs.writeFileSync(path.join(dir, "scripts/blueprint/calc.py"), "def mul(a, b):\n    return a + b\n", "utf8");
    runGit(dir, ["add", "scripts/blueprint/calc.py"]);
    runGit(dir, ["commit", "-m", "chore: seed buggy python"]);
    const pyBase = runGit(dir, ["rev-parse", "HEAD"]);

    fs.writeFileSync(path.join(dir, "scripts/blueprint/calc.py"), "def mul(a, b):\n    return a * b\n", "utf8");
    fs.writeFileSync(
      path.join(dir, "scripts/blueprint/test_calc.py"),
      "import sys, unittest\nfrom pathlib import Path\nsys.path.insert(0, str(Path(__file__).resolve().parent))\nimport calc\nclass T(unittest.TestCase):\n    def test_mul(self):\n        self.assertEqual(calc.mul(3, 4), 12)\nif __name__ == '__main__':\n    unittest.main()\n",
      "utf8",
    );
    runGit(dir, ["add", "scripts/blueprint"]);
    runGit(dir, ["commit", "-m", "fix: mul bug"]);

    const res = checkFixFeedback({ repoRoot: dir, title: "fix(blueprint): mul", explicitBase: pyBase || baseSha, env: {} });
    assert.equal(res.ok, true, res.errors.join("; "));
    assert.deepEqual(res.redOnBaseFiles, ["scripts/blueprint/test_calc.py"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CI workflow runs scripts/check-fix-feedback.mjs on pull_request events", () => {
  const workflow = fs.readFileSync(path.join(ROOT, ".github/workflows/verify.yml"), "utf8");
  assert.match(workflow, /node scripts\/check-fix-feedback\.mjs/);
  assert.match(workflow, /PR_TITLE:\s*\$\{\{\s*github\.event\.pull_request\.title\s*\}\}/);
});

test("check-fix-feedback fails closed on malformed GITHUB_EVENT_PATH JSON or missing CI pull_request title", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-fixfb-env-"));
  try {
    const badJsonPath = path.join(dir, "bad-event.json");
    fs.writeFileSync(badJsonPath, "{not valid json", "utf8");
    const badRes = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts/check-fix-feedback.mjs")],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          CI: "true",
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: badJsonPath,
          PR_TITLE: "",
        },
        encoding: "utf8",
      },
    );
    assert.notEqual(badRes.status, 0);

    const missingTitlePath = path.join(dir, "empty-event.json");
    fs.writeFileSync(missingTitlePath, JSON.stringify({ pull_request: {} }), "utf8");
    const missingRes = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts/check-fix-feedback.mjs")],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          CI: "true",
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: missingTitlePath,
          PR_TITLE: "",
        },
        encoding: "utf8",
      },
    );
    assert.notEqual(missingRes.status, 0);
    assert.match(`${missingRes.stderr}${missingRes.stdout}`, /title/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

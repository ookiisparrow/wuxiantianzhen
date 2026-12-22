import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ci-guards-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "CI Guard Test"]);
  runGit(dir, ["config", "user.email", "ci-test@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# init\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

type DiffBaseModule = {
  ZERO_SHA: string;
  resolveDiffBase: (
    rootDir: string,
    opts?: { explicitBase?: string | null; env?: NodeJS.ProcessEnv },
  ) => { base: string | null; range: string | null; label: string };
  collectChangedRepoFiles: (
    rootDir: string,
    opts?: {
      explicitBase?: string | null;
      env?: NodeJS.ProcessEnv;
      includeDeleted?: boolean;
      pathspecs?: string[];
    },
  ) => {
    base: string | null;
    range: string | null;
    scope: string;
    entries: Array<{ status: string; path: string; source: string }>;
    files: string[];
  };
};

type HtmlPreviewModule = {
  collectChangedHtmlFiles: (
    rootDir?: string,
    opts?: { explicitBase?: string | null; env?: NodeJS.ProcessEnv },
  ) => { files: string[]; scope: string; base: string | null; range: string | null };
  checkHtmlPreviewFile: (absPath: string) => string[];
};

type SmokeCloudModule = {
  smokeCloudArtifact: (
    outDir?: string,
    opts?: { maxColdStartMs?: number },
  ) => Promise<{
    ok: boolean;
    nodeVersion: string;
    mjsCount: number;
    importMs: number;
    coldStartMs: number;
  }>;
};

type RemoteCiModule = {
  parseWorkflowJobNames: (yamlText: string) => string[];
  loadRequiredCiChecks: (rootDir?: string) => string[];
  parseGithubOwnerRepo: (url: string) => string | null;
  parseCliArgs: (argv: string[]) => {
    commitRef: string;
    allowReason: string | null;
    allowFlagSeen: boolean;
    asJson: boolean;
  };
  findConflictingOpenPrs: (
    prs: Array<{ number?: number; baseRefName?: string; headRefOid?: string; mergeable?: string; mergeStateStatus?: string }>,
    commitSha: string,
  ) => Array<{ number?: number; baseRefName?: string }>;
  evaluateRemoteCheckRuns: (input: {
    requiredChecks: string[];
    checkRuns: Array<{ id?: number; name: string; status: string; conclusion: string | null; html_url?: string }>;
    commitSha: string;
    pushedToOrigin?: boolean;
    allowReason?: string | null;
    conflictingPrs?: Array<{ number?: number; baseRefName?: string; headRefOid?: string; mergeable?: string; mergeStateStatus?: string }>;
  }) => {
    ok: boolean;
    bypassed: boolean;
    allowReason: string | null;
    summary: string;
    passed: Array<{ name: string }>;
    pending: Array<{ name: string }>;
    failed: Array<{ name: string }>;
    missing: Array<{ name: string }>;
  };
};

async function loadCiModules() {
  const diffBase = (await import(pathToFileURL(path.join(ROOT, "scripts/diff-base.mjs")).href)) as DiffBaseModule;
  const htmlPreview = (await import(pathToFileURL(path.join(ROOT, "scripts/check-html-preview.mjs")).href)) as HtmlPreviewModule;
  const smokeCloud = (await import(pathToFileURL(path.join(ROOT, "scripts/smoke-cloud-artifact.mjs")).href)) as SmokeCloudModule;
  const remoteCi = (await import(pathToFileURL(path.join(ROOT, "scripts/check-remote-ci.mjs")).href)) as RemoteCiModule;
  return { diffBase, htmlPreview, smokeCloud, remoteCi };
}

test("CI guard: diff-base and check-html-preview catch committed HTML changes in clean CI, zero-SHA push, and ignore deletions", async () => {
  const { diffBase, htmlPreview } = await loadCiModules();
  const dir = initTempRepo();
  try {
    const baseSha = runGit(dir, ["rev-parse", "HEAD"]);
    fs.mkdirSync(path.join(dir, "design"), { recursive: true });
    const badHtmlPath = path.join(dir, "design/broken-demo.html");
    fs.writeFileSync(badHtmlPath, "<!doctype html><html><head></head><body>hi</body></html>\n", "utf8");
    runGit(dir, ["add", "design/broken-demo.html"]);
    runGit(dir, ["commit", "-m", "add broken html"]);

    // 1) Explicit PR base detects committed HTML even with clean worktree
    const fromPrBase = htmlPreview.collectChangedHtmlFiles(dir, {
      explicitBase: baseSha,
      env: { CI: "true" },
    });
    assert.deepEqual(fromPrBase.files, ["design/broken-demo.html"]);
    assert.match(fromPrBase.scope, /base=/);

    // 2) Zero-SHA first push falls back to HEAD~1 and still catches the HTML
    const fromZeroSha = htmlPreview.collectChangedHtmlFiles(dir, {
      explicitBase: diffBase.ZERO_SHA,
      env: { CI: "true" },
    });
    assert.deepEqual(fromZeroSha.files, ["design/broken-demo.html"]);

    // 3) Clean local worktree without explicit base still checks HEAD~1..HEAD
    const fromCleanLocal = htmlPreview.collectChangedHtmlFiles(dir, { env: {} });
    assert.deepEqual(fromCleanLocal.files, ["design/broken-demo.html"]);

    // 4) The broken HTML fails checkHtmlPreviewFile with viewport + touch-action errors
    const issues = htmlPreview.checkHtmlPreviewFile(badHtmlPath);
    assert.ok(issues.some((x) => x.includes("HTML_VIEWPORT_FIT_COVER")), JSON.stringify(issues));
    assert.ok(issues.some((x) => x.includes("HTML_TOUCH_ACTION")), JSON.stringify(issues));

    // 5) Deleting the HTML in next commit must not trigger missing-file noise
    fs.rmSync(badHtmlPath);
    runGit(dir, ["add", "-A"]);
    runGit(dir, ["commit", "-m", "delete broken html"]);
    const afterDelete = htmlPreview.collectChangedHtmlFiles(dir, {
      explicitBase: baseSha,
      env: { CI: "true" },
    });
    assert.deepEqual(afterDelete.files, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CI guard: diff-base catches committed archive/ edits and deletions for guard:env", async () => {
  const { diffBase } = await loadCiModules();
  const dir = initTempRepo();
  try {
    fs.mkdirSync(path.join(dir, "archive"), { recursive: true });
    fs.writeFileSync(path.join(dir, "archive/frozen.txt"), "v1\n", "utf8");
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-m", "seed archive"]);
    const baseSha = runGit(dir, ["rev-parse", "HEAD"]);

    fs.writeFileSync(path.join(dir, "archive/frozen.txt"), "mutated\n", "utf8");
    runGit(dir, ["add", "archive/frozen.txt"]);
    runGit(dir, ["commit", "-m", "illegally edit archive"]);

    const changed = diffBase.collectChangedRepoFiles(dir, {
      explicitBase: baseSha,
      env: { CI: "true" },
      includeDeleted: true,
      pathspecs: ["archive"],
    });
    assert.deepEqual(changed.files, ["archive/frozen.txt"]);
    assert.equal(changed.entries[0]?.source, "diff");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CI guard: smoke-cloud-artifact passes minimal valid bundle and rejects broken imports or top-level runtime crashes", async () => {
  const { smokeCloud } = await loadCiModules();

  const validDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-smoke-ok-"));
  const badImportDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-smoke-bad-imp-"));
  const badRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-smoke-bad-rt-"));
  try {
    // Minimal valid artifact
    fs.writeFileSync(path.join(validDir, "package.json"), JSON.stringify({ name: "wxtz-api", main: "index.js" }), "utf8");
    fs.writeFileSync(
      path.join(validDir, "entry.mjs"),
      'export async function main(ev){ return ev.action === "__doctor" ? { ok: true, data: { ok: true, collections: 1 } } : { ok: false }; }\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(validDir, "index.js"),
      'exports.main = async (ev) => (await import("./entry.mjs")).main(ev);\n',
      "utf8",
    );
    const okRes = await smokeCloud.smokeCloudArtifact(validDir);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.mjsCount, 1);

    // Artifact with broken relative import in secondary .mjs module
    fs.cpSync(validDir, badImportDir, { recursive: true });
    fs.writeFileSync(path.join(badImportDir, "broken.mjs"), 'import { missing } from "./nope.ts"; export const v = missing;\n', "utf8");
    await assert.rejects(() => smokeCloud.smokeCloudArtifact(badImportDir), /ESM import smoke failed/);

    // Artifact with top-level runtime crash (simulates Node 20 missing API)
    fs.cpSync(validDir, badRuntimeDir, { recursive: true });
    fs.writeFileSync(path.join(badRuntimeDir, "node22only.mjs"), "export const x = globalThis.__missingInNode20();\n", "utf8");
    await assert.rejects(() => smokeCloud.smokeCloudArtifact(badRuntimeDir), /ESM import smoke failed/);
  } finally {
    fs.rmSync(validDir, { recursive: true, force: true });
    fs.rmSync(badImportDir, { recursive: true, force: true });
    fs.rmSync(badRuntimeDir, { recursive: true, force: true });
  }
});

test("CI guard: verify.yml stays aligned with check-remote-ci required checks and Node 20.19 cloud runtime", async () => {
  const { remoteCi } = await loadCiModules();
  const wfText = fs.readFileSync(path.join(ROOT, ".github/workflows/verify.yml"), "utf8");
  const prodRc = JSON.parse(fs.readFileSync(path.join(ROOT, "cloudbaserc.prod.json"), "utf8")) as {
    functions: Array<{ runtime?: string }>;
  };
  const prodRuntime = prodRc.functions[0]?.runtime ?? "";
  assert.equal(prodRuntime, "Nodejs20.19", "Expected cloudbaserc.prod.json runtime to remain Nodejs20.19");

  const required = remoteCi.loadRequiredCiChecks(ROOT);
  assert.equal(required.length, 3, `Expected 3 CI jobs in verify.yml, got ${JSON.stringify(required)}`);
  assert.match(wfText, /WXTZ_DIFF_BASE:/);
  assert.match(wfText, /npm run test:fuzz/);
  assert.match(wfText, /npm run sim:soak/);
  assert.match(wfText, /npm run build:cloud/);
  assert.match(wfText, /node-version:\s*["']20\.19["']/);
  assert.match(wfText, /npm run smoke:cloud/);

  assert.equal(remoteCi.parseGithubOwnerRepo("https://github.com/ookiisparrow/wuxiantianzhen.git"), "ookiisparrow/wuxiantianzhen");
  assert.equal(remoteCi.parseGithubOwnerRepo("git@github.com:ookiisparrow/wuxiantianzhen.git"), "ookiisparrow/wuxiantianzhen");

  // Evaluation matrix: all green, rerun supersedes old failure, pending blocks, failed blocks, unpushed blocks, explicit bypass works
  const allGreen = remoteCi.evaluateRemoteCheckRuns({
    requiredChecks: required,
    commitSha: "abcdef1234567890",
    checkRuns: [
      { id: 1, name: required[0]!, status: "completed", conclusion: "failure" },
      { id: 2, name: required[0]!, status: "completed", conclusion: "success" },
      { id: 3, name: required[1]!, status: "completed", conclusion: "success" },
      { id: 4, name: required[2]!, status: "completed", conclusion: "success" },
    ],
  });
  assert.equal(allGreen.ok, true);
  assert.equal(allGreen.bypassed, false);

  const pendingBlocked = remoteCi.evaluateRemoteCheckRuns({
    requiredChecks: required,
    commitSha: "abcdef1234567890",
    checkRuns: [
      { id: 1, name: required[0]!, status: "in_progress", conclusion: null },
      { id: 2, name: required[1]!, status: "completed", conclusion: "success" },
      { id: 3, name: required[2]!, status: "completed", conclusion: "success" },
    ],
  });
  assert.equal(pendingBlocked.ok, false);
  assert.equal(pendingBlocked.pending.length, 1);

  const unpushedBlocked = remoteCi.evaluateRemoteCheckRuns({
    requiredChecks: required,
    commitSha: "abcdef1234567890",
    pushedToOrigin: false,
    checkRuns: [],
  });
  assert.equal(unpushedBlocked.ok, false);
  assert.match(unpushedBlocked.summary, /尚未推送/);

  const dirtyPrs = remoteCi.findConflictingOpenPrs(
    [
      { number: 33, baseRefName: "main", headRefOid: "abcdef1234567890", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" },
      { number: 32, baseRefName: "main", headRefOid: "other00000000000", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" },
    ],
    "abcdef1234567890",
  );
  assert.equal(dirtyPrs.length, 1);
  const conflictBlocked = remoteCi.evaluateRemoteCheckRuns({
    requiredChecks: required,
    commitSha: "abcdef1234567890",
    checkRuns: [],
    conflictingPrs: dirtyPrs,
  });
  assert.equal(conflictBlocked.ok, false);
  assert.match(conflictBlocked.summary, /PR #33.*CONFLICTING.*git merge origin\/main/);

  const bypassed = remoteCi.evaluateRemoteCheckRuns({
    requiredChecks: required,
    commitSha: "abcdef1234567890",
    checkRuns: [{ id: 1, name: required[0]!, status: "completed", conclusion: "failure" }],
    allowReason: "紧急线上止血，已人工复核",
  });
  assert.equal(bypassed.ok, true);
  assert.equal(bypassed.bypassed, true);

  // CLI must reject empty --allow-unverified-ci reason with exit 2
  const emptyBypassCli = spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts/check-remote-ci.mjs"), "--allow-unverified-ci"],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(emptyBypassCli.status, 2);
});

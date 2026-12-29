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

function extractFormalJobYaml(verifyYaml: string): string {
  const start = verifyYaml.search(/^ {2}formal:\s*$/m);
  assert.ok(start >= 0, "Expected jobs.formal in .github/workflows/verify.yml");
  const rest = verifyYaml.slice(start + 1);
  const nextJob = rest.search(/\n {2}[a-zA-Z0-9_-]+:\s*\n/);
  return nextJob < 0 ? verifyYaml.slice(start) : verifyYaml.slice(start, start + 1 + nextJob);
}

function extractDetectFormalScript(formalJobYaml: string): string {
  const lines = formalJobYaml.split(/\r?\n/);
  const idIdx = lines.findIndex((line) => /^ {8}id:\s*detect-formal\s*$/.test(line));
  assert.ok(idIdx >= 0, "Expected step id: detect-formal inside jobs.formal");
  let runIdx = -1;
  for (let i = idIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^ {6}-\s+/.test(line)) break;
    if (/^ {8}run:\s*\|\s*$/.test(line)) {
      runIdx = i;
      break;
    }
  }
  assert.ok(runIdx >= 0, "Expected block scalar run: | in detect-formal step");
  const bodyLines: string[] = [];
  for (let i = runIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim() !== "" && !line.startsWith("          ")) break;
    bodyLines.push(line.startsWith("          ") ? line.slice(10) : "");
  }
  const script = bodyLines.join("\n").trim();
  assert.ok(script.length > 0, "Expected non-empty detect-formal shell script");
  return script;
}

function commitIndexPaths(cwd: string, parentSha: string, relPaths: ReadonlyArray<string>, message: string): string {
  const blobSha = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd,
    input: "v1\n",
    encoding: "utf8",
  }).trim();
  const indexInput = `${relPaths.map((relPath) => `100644 ${blobSha}\t${relPath}`).join("\n")}\n`;
  execFileSync("git", ["update-index", "--index-info"], {
    cwd,
    input: indexInput,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const treeSha = runGit(cwd, ["write-tree"]);
  const commitSha = runGit(cwd, ["commit-tree", treeSha, "-p", parentSha, "-m", message]);
  runGit(cwd, ["update-ref", "HEAD", commitSha]);
  return commitSha;
}

function runDetectFormalUnderPipefail(
  script: string,
  cwd: string,
  envOverrides: { EVENT_NAME: string; PR_BASE_SHA?: string },
): { runTlc: string; stdout: string; stderr: string } {
  const outPath = path.join(cwd, `.gh-output-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(outPath, "", "utf8");
  try {
    const res = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_OUTPUT: outPath,
        EVENT_NAME: envOverrides.EVENT_NAME,
        PR_BASE_SHA: envOverrides.PR_BASE_SHA ?? "",
      },
    });
    assert.equal(
      res.status,
      0,
      `detect-formal exited ${String(res.status)} (signal=${String(res.signal)})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );
    const outContent = fs.readFileSync(outPath, "utf8").trim();
    const match = /^run_tlc=(true|false)$/m.exec(outContent);
    assert.ok(match, `Expected run_tlc=true|false in GITHUB_OUTPUT, got: ${JSON.stringify(outContent)}`);
    return { runTlc: match[1]!, stdout: res.stdout, stderr: res.stderr };
  } finally {
    fs.rmSync(outPath, { force: true });
  }
}

test("CI guard: verify.yml jobs.formal stays unskipped for Ruleset and detect-formal is pipefail/SIGPIPE-safe above 128 KiB", () => {
  const verifyYaml = fs.readFileSync(path.join(ROOT, ".github/workflows/verify.yml"), "utf8");
  const formalJobYaml = extractFormalJobYaml(verifyYaml);

  assert.doesNotMatch(
    formalJobYaml,
    /^ {4}if\s*:/m,
    "jobs.formal must never declare a job-level if: (skipped conclusion deadlocks Ruleset 29841868 and pr:merge)",
  );

  const stepBlocks = formalJobYaml
    .split(/\r?\n(?= {6}- name: )/)
    .filter((chunk) => chunk.startsWith("      - name: "));
  const detectIdx = stepBlocks.findIndex((block) => /^\s*id:\s*detect-formal\s*$/m.test(block));
  const gateZeroIdx = stepBlocks.findIndex((block) => block.includes("node scripts/check-stitch-territory.mjs"));
  assert.ok(gateZeroIdx >= 0 && detectIdx > gateZeroIdx, "Gate 0 must execute before detect-formal in jobs.formal");
  assert.doesNotMatch(
    stepBlocks[gateZeroIdx]!,
    /steps\.detect-formal\.outputs\.run_tlc/,
    "Gate 0 in jobs.formal must always run on pull_request regardless of run_tlc",
  );

  const gatedAfterDetect = stepBlocks.slice(detectIdx + 1);
  assert.ok(gatedAfterDetect.length >= 11, `Expected setup + 6 formal steps after detect-formal, got ${gatedAfterDetect.length}`);
  for (const block of gatedAfterDetect) {
    assert.match(
      block,
      /if:\s*steps\.detect-formal\.outputs\.run_tlc\s*==\s*'true'/,
      `Step after detect-formal must be gated on run_tlc == 'true':\n${block}`,
    );
  }

  const script = extractDetectFormalScript(formalJobYaml);
  assert.doesNotMatch(script, /\bgit\b[^\n|]*\|/, "detect-formal must never pipe git diff directly into grep under pipefail");

  const dir = initTempRepo();
  try {
    const baseSha = runGit(dir, ["rev-parse", "HEAD"]);
    const bulkNonFormalPaths = Array.from(
      { length: 2200 },
      (_, idx) =>
        `packages/cloud/src/module_${String(idx).padStart(4, "0")}/中文业务路径_防管道缓冲区截断校验文件_${String(idx).padStart(4, "0")}.ts`,
    );
    bulkNonFormalPaths.push(".github/workflows/nightly-deep.yml", "formal_notes.md");
    const totalPathBytes = bulkNonFormalPaths.reduce((sum, item) => sum + Buffer.byteLength(item, "utf8") + 1, 0);
    assert.ok(totalPathBytes > 192 * 1024, `Expected > 192 KiB diff path list, got ${totalPathBytes} B`);

    commitIndexPaths(dir, baseSha, ["formal/00_lead_model.tla", ...bulkNonFormalPaths], "formal at line 1 + >192KiB");
    const diffBytes = Buffer.byteLength(
      execFileSync("git", ["-c", "core.quotepath=false", "diff", "--no-renames", "--name-only", `${baseSha}...HEAD`], {
        cwd: dir,
        maxBuffer: 16 * 1024 * 1024,
      }),
    );
    assert.ok(diffBytes > 192 * 1024, `Expected git diff stdout > 192 KiB, got ${diffBytes} B`);
    const hitFormalLarge = runDetectFormalUnderPipefail(script, dir, {
      EVENT_NAME: "pull_request",
      PR_BASE_SHA: baseSha,
    });
    assert.equal(hitFormalLarge.runTlc, "true");

    runGit(dir, ["read-tree", baseSha]);
    const nonFormalHead = commitIndexPaths(dir, baseSha, bulkNonFormalPaths, "non-formal >192KiB");
    const skipLargeNonFormal = runDetectFormalUnderPipefail(script, dir, {
      EVENT_NAME: "pull_request",
      PR_BASE_SHA: baseSha,
    });
    assert.equal(skipLargeNonFormal.runTlc, "false");

    const pushOnNonFormal = runDetectFormalUnderPipefail(script, dir, {
      EVENT_NAME: "push",
      PR_BASE_SHA: baseSha,
    });
    assert.equal(pushOnNonFormal.runTlc, "true");

    const dispatchOnNonFormal = runDetectFormalUnderPipefail(script, dir, {
      EVENT_NAME: "workflow_dispatch",
    });
    assert.equal(dispatchOnNonFormal.runTlc, "true");

    runGit(dir, ["read-tree", baseSha]);
    commitIndexPaths(dir, baseSha, ["scripts/formal/formal-runner-common.mjs"], "touch formal script");
    assert.equal(
      runDetectFormalUnderPipefail(script, dir, { EVENT_NAME: "pull_request", PR_BASE_SHA: baseSha }).runTlc,
      "true",
    );

    runGit(dir, ["read-tree", baseSha]);
    commitIndexPaths(dir, baseSha, [".github/workflows/verify.yml"], "touch verify workflow");
    assert.equal(
      runDetectFormalUnderPipefail(script, dir, { EVENT_NAME: "pull_request", PR_BASE_SHA: baseSha }).runTlc,
      "true",
    );

    runGit(dir, ["read-tree", baseSha]);
    const seededFormalBase = commitIndexPaths(dir, baseSha, ["formal/RenamedAway.tla"], "seed formal file");
    execFileSync("git", ["update-index", "--force-remove", "formal/RenamedAway.tla"], { cwd: dir });
    commitIndexPaths(dir, seededFormalBase, ["docs/RenamedAway.txt"], "move formal file outside formal/");
    assert.equal(
      runDetectFormalUnderPipefail(script, dir, { EVENT_NAME: "pull_request", PR_BASE_SHA: seededFormalBase }).runTlc,
      "true",
    );

    runGit(dir, ["update-ref", "HEAD", nonFormalHead]);
    assert.equal(
      runDetectFormalUnderPipefail(script, dir, { EVENT_NAME: "pull_request", PR_BASE_SHA: "" }).runTlc,
      "true",
    );
    assert.equal(
      runDetectFormalUnderPipefail(script, dir, {
        EVENT_NAME: "pull_request",
        PR_BASE_SHA: "0000000000000000000000000000000000000000",
      }).runTlc,
      "true",
    );
    assert.equal(
      runDetectFormalUnderPipefail(script, dir, {
        EVENT_NAME: "pull_request",
        PR_BASE_SHA: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      }).runTlc,
      "true",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CI guard: nightly-deep.yml runs scheduled 03:17 CST deep formal, FC_NUM_RUNS=2000 fuzz, soak, release env guard, and Node 20.19 smoke", () => {
  const nightlyPath = path.join(ROOT, ".github/workflows/nightly-deep.yml");
  assert.equal(fs.existsSync(nightlyPath), true, "Expected .github/workflows/nightly-deep.yml to exist");
  const nightlyYaml = fs.readFileSync(nightlyPath, "utf8");

  assert.match(nightlyYaml, /^on:\s*$[\s\S]*?schedule:\s*\r?\n\s*-\s*cron:\s*["']17 19 \* \* \*["']/m);
  assert.match(nightlyYaml, /^ {2}workflow_dispatch:\s*$/m);
  assert.match(nightlyYaml, /^permissions:\s*\r?\n {2}contents:\s*read\s*$/m);
  assert.doesNotMatch(nightlyYaml, /:\s*write\b/, "nightly-deep.yml must remain strictly read-only");

  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const formalSlugs = Object.keys(pkgJson.scripts ?? {})
    .map((key) => /^formal:([a-z0-9-]+)$/.exec(key)?.[1] ?? "")
    .filter(Boolean)
    .sort();
  assert.ok(formalSlugs.length >= 6);
  for (const slug of formalSlugs) {
    assert.match(
      nightlyYaml,
      new RegExp(`\\bnpm run formal:${slug}\\b`),
      `nightly-deep.yml missing npm run formal:${slug}`,
    );
  }

  assert.match(nightlyYaml, /\bnode scripts\/guard-env\.mjs --release\b/);
  assert.match(nightlyYaml, /\bnpm run test:fuzz\b/);
  assert.match(nightlyYaml, /FC_NUM_RUNS:\s*["']2000["']|\bFC_NUM_RUNS=2000\b/);
  assert.match(nightlyYaml, /#246\b/);
  assert.match(nightlyYaml, /\bnpm run sim:soak\b/);
  assert.match(nightlyYaml, /node-version:\s*["']20\.19["']/);
  assert.match(nightlyYaml, /\bnpm run build:cloud\b/);
  assert.match(nightlyYaml, /\bnpm run smoke:cloud\b/);

  const referencedTestPaths = [...nightlyYaml.matchAll(/\bpackages\/[A-Za-z0-9_./-]+\.test\.ts\b/g)].map((m) => m[0]);
  const expectedDeepFuzzPaths = [
    "packages/shared/src/__tests__/wave1_properties.test.ts",
    "packages/cloud/src/__tests__/fast_check_invariants.test.ts",
    "packages/cloud/src/__tests__/stateful_conformance.test.ts",
    "packages/cloud/src/__tests__/stateful_invariant_fuzz.test.ts",
  ];
  assert.deepEqual(referencedTestPaths, expectedDeepFuzzPaths);
  for (const relPath of referencedTestPaths) {
    const absPath = path.join(ROOT, relPath);
    assert.equal(fs.existsSync(absPath) && fs.statSync(absPath).isFile(), true, `Missing nightly test file: ${relPath}`);
  }
});

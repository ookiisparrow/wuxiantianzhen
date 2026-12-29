import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const HOOK_SCRIPT = path.join(ROOT, "scripts/hooks/pre-commit-verify-guard.mjs");
const TURN_HOOK_SCRIPT = path.join(ROOT, "scripts/hooks/turn-snapshot-guard.mjs");
const STOP_HOOK_SCRIPT = path.join(ROOT, "scripts/hooks/stop-complex-diff-guard.mjs");
const PRE_COMMIT_GUARD_SCRIPT = path.join(ROOT, "scripts/pre-commit-guard.mjs");
const PRE_COMMIT_HOOK_SH = path.join(ROOT, ".githooks/pre-commit");
const AI_REVIEW_SCRIPT = path.join(ROOT, "scripts/ai-review.mjs");
const AI_REVIEW_SCHEMA = path.join(ROOT, "scripts/ai-review-schema.json");
const HOOKS_JSON = path.join(ROOT, ".agents/hooks.json");

type VerifyReceiptModule = {
  REQUIRED_VERIFY_STEPS: readonly string[];
  getReceiptPath: (rootDir?: string) => string;
  computeWorktreeState: (rootDir?: string) => {
    ok: boolean;
    commit: string;
    worktreeTreeHash: string;
    worktreeFingerprint: string;
  };
  writeVerifyReceipt: (
    rootDir: string,
    opts: { steps: Array<{ name: string; ok: boolean; durationMs: number }>; startedAtMs: number; finishedAtMs?: number },
  ) => { commit: string; verifiedTreeHash: string; digest: string };
  evaluateVerifyReceipt: (
    rootDir?: string,
    opts?: { targetCommit?: string },
  ) => { okForStatus: boolean; okForPush: boolean; status: string; reason: string };
};

type PrePushModule = {
  checkPrePushRefs: (
    rootDir: string,
    refs: Array<{ localRef: string; localSha: string; remoteRef: string; remoteSha: string }>,
  ) => { ok: boolean; failures: Array<{ ref: string; reason: string }> };
};

type PreCommitHookModule = {
  inspectCommandForHookBypass: (
    commandLine: string,
    fallbackCwd?: string,
  ) => { decision: "allow" } | { decision: "deny"; reason: string };
};

type AiReviewFinding = {
  severity: "blocker" | "warning";
  file: string;
  line?: number;
  category: "security" | "correctness" | "data-integrity" | "ux-copy" | "test-or-docs" | "other";
  title: string;
  detail: string;
  suggestion: string;
};

type AiReviewVerdict =
  | {
      kind: "runner_error";
      ok: false;
      exitCode: 2;
      reason: string;
      stderr: string;
    }
  | {
      kind: "reviewed";
      ok: boolean;
      exitCode: 0 | 1;
      status: "pass" | "warn" | "block";
      summary: string;
      findings: AiReviewFinding[];
      blockers: AiReviewFinding[];
      warnings: AiReviewFinding[];
      meta: { durationSeconds: number | null; usage: unknown };
    };

type AiReviewReceipt = {
  schemaVersion: number;
  commit: string;
  reviewedTreeHash: string;
  worktreeFingerprint: string;
  baseRef: string | null;
  status: "pass" | "warn" | "block";
  blockerCount: number;
  warningCount: number;
  finishedAt: string;
  digest: string;
};

type AiReviewReceiptEval =
  | { status: "missing" }
  | { status: "stale" }
  | { status: "pass" | "warn" | "block"; receipt: AiReviewReceipt };

type AiReviewModule = {
  AI_REVIEW_RECEIPT_REL_PATH: string;
  AI_REVIEW_RECEIPT_SCHEMA_VERSION: number;
  getAiReviewReceiptPath: (rootDir?: string) => string;
  computeAiReviewReceiptDigest: (receipt: Record<string, unknown>) => string;
  writeAiReviewReceipt: (
    rootDir: string,
    verdict: { status: "pass" | "warn" | "block"; blockers?: unknown[]; warnings?: unknown[] },
  ) => AiReviewReceipt;
  evaluateAiReviewReceipt: (rootDir: string, currentState?: unknown) => AiReviewReceiptEval;
  parseCliArgs: (argv: string[]) => {
    cached: boolean;
    base: string | null;
    model: string | null;
    effort: string | null;
    timeout: string;
    maxDiffBytes: number;
    json: boolean;
    agyBin: string;
    help: boolean;
  };
  collectDiffContext: (
    rootDir: string,
    opts?: { cached?: boolean; base?: string | null; maxDiffBytes?: number },
  ) => {
    hasChanges: boolean;
    scopeLabel: string;
    filesSummary: string;
    diffText: string;
    truncated: boolean;
    totalBytes: number;
  };
  buildReviewPrompt: (diffContext: {
    hasChanges: boolean;
    scopeLabel: string;
    filesSummary: string;
    diffText: string;
    truncated: boolean;
    totalBytes: number;
  }) => string;
  evaluateAiReviewOutput: (raw: { exitCode: number; stdout: string; stderr: string }) => AiReviewVerdict;
};

type StopGuardModule = {
  isProdCodePath: (relPath: string) => boolean;
  classifyWorktreeComplexity: (
    rootDir: string,
    opts?: { baseCommit?: string | null },
  ) => {
    isComplex: boolean;
    prodCodeFiles: number;
    prodCodeChurn: number;
    touchedPackages: number;
    sampleFiles: string[];
  };
};

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempGitRepo(opts: { withGitHooks?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-cli-verify-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Test Bot"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), "/.local-dev/\n", "utf8");
  fs.writeFileSync(path.join(dir, "app.txt"), "v1\n", "utf8");
  if (opts.withGitHooks !== false) {
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".githooks"), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "scripts/verify-receipt.mjs"), path.join(dir, "scripts/verify-receipt.mjs"));
    fs.copyFileSync(PRE_COMMIT_GUARD_SCRIPT, path.join(dir, "scripts/pre-commit-guard.mjs"));
    fs.copyFileSync(PRE_COMMIT_HOOK_SH, path.join(dir, ".githooks/pre-commit"));
    fs.chmodSync(path.join(dir, ".githooks/pre-commit"), 0o755);
  }
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "init"]);
  if (opts.withGitHooks !== false) {
    runGit(dir, ["config", "--local", "core.hooksPath", ".githooks"]);
  }
  return dir;
}

function runJsonHook(scriptPath: string, payload: Record<string, unknown>): Record<string, unknown> {
  const res = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  assert.equal(res.status, 0, `hook ${path.basename(scriptPath)} exited ${String(res.status)}, stderr=${res.stderr}`);
  return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
}

function writeRepoFile(repoDir: string, relPath: string, content: string): void {
  const abs = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

let fakeAgyCounter = 0;

function createFakeAgyBinary(
  dir: string,
  config: {
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    recordArgsPath?: string;
    mutateFilePath?: string;
    mutateAppend?: string;
  },
): string {
  fakeAgyCounter += 1;
  const jsPath = path.join(dir, `fake-agy-${fakeAgyCounter}.mjs`);
  const shPath = path.join(dir, `fake-agy-${fakeAgyCounter}.sh`);
  const scriptBody = `import fs from "node:fs";
const args = process.argv.slice(2);
const recordPath = ${JSON.stringify(config.recordArgsPath ?? null)};
if (recordPath) {
  fs.writeFileSync(recordPath, JSON.stringify(args, null, 2), "utf8");
}
const mutatePath = ${JSON.stringify(config.mutateFilePath ?? null)};
if (mutatePath) {
  fs.appendFileSync(mutatePath, ${JSON.stringify(config.mutateAppend ?? "")}, "utf8");
}
const out = ${JSON.stringify(config.stdout ?? "")};
const err = ${JSON.stringify(config.stderr ?? "")};
if (out) process.stdout.write(out);
if (err) process.stderr.write(err);
process.exit(${Number(config.exitCode ?? 0)});
`;
  fs.writeFileSync(jsPath, scriptBody, "utf8");
  fs.writeFileSync(shPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(jsPath)} "$@"\n`, "utf8");
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

async function loadModules() {
  const receiptMod = (await import(pathToFileURL(path.join(ROOT, "scripts/verify-receipt.mjs")).href)) as VerifyReceiptModule;
  const prePushMod = (await import(pathToFileURL(path.join(ROOT, "scripts/pre-push-guard.mjs")).href)) as PrePushModule;
  const hookMod = (await import(pathToFileURL(HOOK_SCRIPT).href)) as PreCommitHookModule;
  const stopGuardMod = (await import(pathToFileURL(STOP_HOOK_SCRIPT).href)) as StopGuardModule;
  const aiReviewMod = (await import(pathToFileURL(AI_REVIEW_SCRIPT).href)) as AiReviewModule;
  return { receiptMod, prePushMod, hookMod, stopGuardMod, aiReviewMod };
}

test(".agents/hooks.json wires PreToolUse, PreInvocation turn-snapshot, and Stop guards cleanly", () => {
  assert.equal(fs.existsSync(HOOKS_JSON), true, ".agents/hooks.json must exist");
  assert.equal(fs.existsSync(PRE_COMMIT_HOOK_SH), true, ".githooks/pre-commit must exist");
  const parsed = JSON.parse(fs.readFileSync(HOOKS_JSON, "utf8")) as Record<string, Record<string, unknown>>;

  const preTool = (parsed["pre-commit-verify-guard"]?.PreToolUse ?? []) as Array<{
    matcher?: string;
    hooks?: Array<{ type?: string; command?: string; timeout?: number }>;
  }>;
  assert.equal(preTool[0]?.matcher, "run_command");
  assert.match(preTool[0]?.hooks?.[0]?.command ?? "", /scripts\/hooks\/pre-commit-verify-guard\.mjs/);

  const preInv = (parsed["turn-snapshot-guard"]?.PreInvocation ?? []) as Array<Record<string, unknown>>;
  assert.equal(preInv.length, 1);
  assert.equal(preInv[0]?.type, "command");
  assert.equal(Object.prototype.hasOwnProperty.call(preInv[0] ?? {}, "matcher"), false);
  assert.match(String(preInv[0]?.command ?? ""), /scripts\/hooks\/turn-snapshot-guard\.mjs/);

  const stopHooks = (parsed["stop-complex-diff-guard"]?.Stop ?? []) as Array<Record<string, unknown>>;
  assert.equal(stopHooks.length, 1);
  assert.equal(stopHooks[0]?.type, "command");
  assert.equal(Object.prototype.hasOwnProperty.call(stopHooks[0] ?? {}, "matcher"), false);
  assert.match(String(stopHooks[0]?.command ?? ""), /scripts\/hooks\/stop-complex-diff-guard\.mjs/);
});

test("verify -> git add -> git commit -> git push succeeds via tree hash, while TOCTOU, partial staging, and shell bypasses are blocked by .githooks/pre-commit", async () => {
  const { receiptMod, prePushMod } = await loadModules();
  const dir = initTempGitRepo({ withGitHooks: true });
  try {
    const allOkSteps = receiptMod.REQUIRED_VERIFY_STEPS.map((name) => ({ name, ok: true, durationMs: 10 }));

    // 1) verify -> git add -> git commit -> pre-push works seamlessly
    writeRepoFile(dir, "app.txt", "v2\n");
    writeRepoFile(dir, "new-file.ts", "export const ok = true;\n");
    receiptMod.writeVerifyReceipt(dir, { steps: allOkSteps, startedAtMs: Date.now() - 100 });
    assert.equal(receiptMod.evaluateVerifyReceipt(dir).status, "valid_dirty_uncommitted");

    runGit(dir, ["add", "app.txt", "new-file.ts"]);
    assert.equal(receiptMod.evaluateVerifyReceipt(dir).status, "valid_dirty_uncommitted");

    const commitOk = spawnSync("git", ["commit", "-m", "v2"], { cwd: dir, encoding: "utf8" });
    assert.equal(commitOk.status, 0, commitOk.stderr);
    const head2 = runGit(dir, ["rev-parse", "HEAD"]);
    const pushOk = prePushMod.checkPrePushRefs(dir, [
      { localRef: "refs/heads/feat/verified-branch", localSha: head2, remoteRef: "refs/heads/feat/verified-branch", remoteSha: "0".repeat(40) },
    ]);
    assert.equal(pushOk.ok, true, JSON.stringify(pushOk.failures));

    // 2) Chained TOCTOU mutation before git commit is blocked by .githooks/pre-commit
    const toctouRes = spawnSync(
      "sh",
      ["-c", 'printf "UNVERIFIED\\n" > app.txt && git add app.txt && git commit -m "toctou"'],
      { cwd: dir, encoding: "utf8" },
    );
    assert.notEqual(toctouRes.status, 0);
    assert.equal(runGit(dir, ["rev-parse", "HEAD"]), head2);

    // 3) Partial staging / broken index diverging from verified worktree is blocked
    writeRepoFile(dir, "app.txt", "BROKEN_IN_INDEX\n");
    runGit(dir, ["add", "app.txt"]);
    writeRepoFile(dir, "app.txt", "FIXED_IN_WORKTREE\n");
    receiptMod.writeVerifyReceipt(dir, { steps: allOkSteps, startedAtMs: Date.now() - 100 });
    const partialRes = spawnSync("git", ["commit", "-m", "broken index"], { cwd: dir, encoding: "utf8" });
    assert.notEqual(partialRes.status, 0);
    assert.match(partialRes.stderr, /staged_differs_from_verified_worktree/);

    // 4) Shell and git flag bypasses cannot evade .githooks/pre-commit
    fs.rmSync(receiptMod.getReceiptPath(dir), { force: true });
    const bypassCommands: Array<[string, string]> = [
      [dir, 'git --no-optional-locks commit -am "b1"'],
      [dir, "git commit -am --dry-run"],
      [dir, 'git -c alias.ci=commit ci -am "b3"'],
      [dir, '(git commit -am "b4")'],
      [dir, 'env git commit -am "b5"'],
      [dir, `sh -c 'git commit -am "b6"'`],
      [os.tmpdir(), `cd ${JSON.stringify(dir)} && git commit -am "b7"`],
    ];
    for (const [cwd, cmd] of bypassCommands) {
      writeRepoFile(dir, "app.txt", `mut-${cmd}\n`);
      const res = spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8" });
      assert.notEqual(res.status, 0, `expected .githooks/pre-commit to block: ${cmd}`);
      assert.equal(runGit(dir, ["rev-parse", "HEAD"]), head2);
    }

    // 5) Dangling symlink retargeting and untracked chmod +x invalidate treeHash
    fs.symlinkSync("/nonexistent-A", path.join(dir, "dangling-link"));
    writeRepoFile(dir, "exec.sh", "#!/bin/sh\necho hi\n");
    fs.chmodSync(path.join(dir, "exec.sh"), 0o644);
    const st1 = receiptMod.computeWorktreeState(dir);
    fs.unlinkSync(path.join(dir, "dangling-link"));
    fs.symlinkSync("/nonexistent-B", path.join(dir, "dangling-link"));
    const st2 = receiptMod.computeWorktreeState(dir);
    assert.notEqual(st1.worktreeTreeHash, st2.worktreeTreeHash);
    fs.chmodSync(path.join(dir, "exec.sh"), 0o755);
    const st3 = receiptMod.computeWorktreeState(dir);
    assert.notEqual(st2.worktreeTreeHash, st3.worktreeTreeHash);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PreToolUse guard blocks --no-verify, core.hooksPath tampering, and uninstalled hooks while allowing safe commands", async () => {
  const { hookMod } = await loadModules();
  const guarded = initTempGitRepo({ withGitHooks: true });
  const unhooked = initTempGitRepo({ withGitHooks: true });
  const unrelated = initTempGitRepo({ withGitHooks: false });
  try {
    runGit(unhooked, ["config", "--local", "--unset", "core.hooksPath"]);

    const mustDeny: Array<[string, string]> = [
      [guarded, 'git commit --no-verify -m "skip"'],
      [guarded, 'git commit -anm "skip"'],
      [guarded, `sh -c 'git commit -n -m "skip"'`],
      [guarded, 'git -c core.hooksPath=/dev/null commit -am "skip"'],
      [guarded, "git push --no-verify origin main"],
      [guarded, "git config core.hooksPath /tmp/empty"],
      [unhooked, 'git commit -m "missing hooksPath"'],
    ];
    for (const [cwd, cmd] of mustDeny) {
      const dec = hookMod.inspectCommandForHookBypass(cmd, cwd);
      assert.equal(dec.decision, "deny", `expected deny for: ${cmd}`);
    }

    const mustAllow: Array<[string, string]> = [
      [guarded, 'git commit -m "normal commit"'],
      [guarded, 'git commit -m "mention --no-verify in message"'],
      [guarded, "git commit --short"],
      [guarded, "git commit --porcelain"],
      [guarded, "cat <<'EOF'\ngit commit --no-verify -m docs\nEOF"],
      [guarded, 'git status # ; git commit --no-verify -m "comment"'],
      [guarded, `cd ${JSON.stringify(unrelated)} && git commit --no-verify --allow-empty -m "other"`],
    ];
    for (const [cwd, cmd] of mustAllow) {
      const dec = hookMod.inspectCommandForHookBypass(cmd, cwd);
      assert.equal(dec.decision, "allow", `expected allow for: ${cmd}, got ${JSON.stringify(dec)}`);
    }
  } finally {
    fs.rmSync(guarded, { recursive: true, force: true });
    fs.rmSync(unhooked, { recursive: true, force: true });
    fs.rmSync(unrelated, { recursive: true, force: true });
  }
});

test("ai-review-schema.json, output parsing, prompt blind spots (including R100 renames), UTF-8 truncation, and CLI validation", async () => {
  const { aiReviewMod } = await loadModules();
  const schema = JSON.parse(fs.readFileSync(AI_REVIEW_SCHEMA, "utf8")) as {
    type?: string;
    additionalProperties?: boolean;
    required?: string[];
    properties?: Record<string, unknown>;
  };
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["summary", "findings"]);
  assert.equal(Object.prototype.hasOwnProperty.call(schema.properties ?? {}, "passed"), false);
  const findingsItemSchema = (schema.properties?.findings as { items?: { required?: string[] } } | undefined)?.items;
  assert.deepEqual(findingsItemSchema?.required?.[0], "scope");
  assert.equal(findingsItemSchema?.required?.includes("scope"), true);

  const blockerRes = aiReviewMod.evaluateAiReviewOutput({
    exitCode: 0,
    stderr: "",
    stdout: JSON.stringify({
      status: "SUCCESS",
      structured_output: {
        summary: "Auth bypass.",
        findings: [
          {
            scope: "introduced",
            severity: "blocker",
            file: "packages/cloud/src/runtime/router.ts",
            line: 42,
            category: "security",
            title: "Missing role check",
            detail: "Unauthenticated route.",
            suggestion: "Require admin role.",
          },
        ],
      },
    }),
  });
  assert.equal(blockerRes.kind, "reviewed");
  if (blockerRes.kind === "reviewed") {
    assert.equal(blockerRes.status, "block");
    assert.equal(blockerRes.exitCode, 1);
  }

  const renamePrompt = aiReviewMod.buildReviewPrompt({
    hasChanges: true,
    scopeLabel: "test",
    filesSummary: "R100\tscripts/a.ts\tpackages/admin/src/moved.ts\nR095\tpackages/mp-weaver/a.wxml\tpackages/mp-weaver/b.wxml",
    diffText: "+test",
    truncated: false,
    totalBytes: 5,
  });
  assert.equal(renamePrompt.includes("Weaver UX & copy"), true);
  assert.equal(renamePrompt.includes("Verification map drift"), true);

  assert.throws(() => aiReviewMod.parseCliArgs(["--cached", "--base", "main"]));
  assert.throws(() => aiReviewMod.parseCliArgs(["--base="]));
  assert.throws(() => aiReviewMod.parseCliArgs(["--base=--output=/tmp/evil"]));

  const repoDir = initTempGitRepo({ withGitHooks: false });
  try {
    writeRepoFile(repoDir, "cn.ts", `export const s = "${"织".repeat(9000)}";\n`);
    for (const maxDiffBytes of [500, 501, 502, 503, 60000]) {
      const ctx = aiReviewMod.collectDiffContext(repoDir, { maxDiffBytes });
      assert.equal(ctx.diffText.includes("\uFFFD"), false, `U+FFFD found at maxDiffBytes=${maxDiffBytes}`);
    }
    const outFile = path.join(os.tmpdir(), `wxtz-no-inject-${Date.now()}`);
    assert.throws(() => aiReviewMod.collectDiffContext(repoDir, { base: `--output=${outFile}` }));
    assert.equal(fs.existsSync(`${outFile}...HEAD`), false);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("ai-review.mjs enforces mid-run race rejection, subdirectory root resolution, and anti-forgery receipt validation", async () => {
  const { aiReviewMod } = await loadModules();
  const repoDir = initTempGitRepo({ withGitHooks: false });
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-fake-agy-"));
  try {
    writeRepoFile(repoDir, "packages/cloud/src/a.ts", "export const a = 1;\n");
    writeRepoFile(repoDir, "packages/shared/src/sibling.ts", "export const b = 2;\n");

    // 1) Mid-run mutation refuses to write receipt
    const mutAgy = createFakeAgyBinary(binDir, {
      exitCode: 0,
      mutateFilePath: path.join(repoDir, "packages/cloud/src/a.ts"),
      mutateAppend: "export const UNREVIEWED = true;\n",
      stdout: JSON.stringify({ status: "SUCCESS", structured_output: { summary: "ok", findings: [] } }),
    });
    const mutRun = spawnSync(process.execPath, [AI_REVIEW_SCRIPT, "--agy-bin", mutAgy, "--json"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(mutRun.status, 0);
    assert.equal(aiReviewMod.evaluateAiReviewReceipt(repoDir).status, "missing");

    // 2) Subdirectory execution resolves git root and includes sibling untracked files
    const argsPath = path.join(binDir, "sub-args.json");
    const passAgy = createFakeAgyBinary(binDir, {
      exitCode: 0,
      recordArgsPath: argsPath,
      stdout: JSON.stringify({ status: "SUCCESS", structured_output: { summary: "ok", findings: [] } }),
    });
    const subCwd = path.join(repoDir, "packages/cloud");
    const subRun = spawnSync(process.execPath, [AI_REVIEW_SCRIPT, "--agy-bin", passAgy, "--json"], {
      cwd: subCwd,
      encoding: "utf8",
    });
    assert.equal(subRun.status, 0, subRun.stderr);
    const recordedArgs = JSON.parse(fs.readFileSync(argsPath, "utf8")) as string[];
    const promptArg = recordedArgs[recordedArgs.indexOf("-p") + 1] ?? "";
    assert.match(promptArg, /packages\/shared\/src\/sibling\.ts/);
    assert.equal(fs.existsSync(path.join(repoDir, ".local-dev/ai-review-receipt.json")), true);
    assert.equal(fs.existsSync(path.join(subCwd, ".local-dev/ai-review-receipt.json")), false);
    assert.equal(aiReviewMod.evaluateAiReviewReceipt(repoDir).status, "pass");

    // 3) Anti-forgery digest, count consistency, and future timestamp checks
    aiReviewMod.writeAiReviewReceipt(repoDir, { status: "block", blockers: [{}], warnings: [] });
    assert.equal(aiReviewMod.evaluateAiReviewReceipt(repoDir).status, "block");
    const rPath = aiReviewMod.getAiReviewReceiptPath(repoDir);
    const tampered = JSON.parse(fs.readFileSync(rPath, "utf8")) as Record<string, unknown>;
    tampered.status = "pass";
    fs.writeFileSync(rPath, JSON.stringify(tampered), "utf8");
    assert.equal(aiReviewMod.evaluateAiReviewReceipt(repoDir).status, "stale");

    tampered.digest = aiReviewMod.computeAiReviewReceiptDigest(tampered);
    fs.writeFileSync(rPath, JSON.stringify(tampered), "utf8");
    assert.equal(aiReviewMod.evaluateAiReviewReceipt(repoDir).status, "stale");

    tampered.blockerCount = 0;
    tampered.finishedAt = "2099-01-01T00:00:00.000Z";
    tampered.digest = aiReviewMod.computeAiReviewReceiptDigest(tampered);
    fs.writeFileSync(rPath, JSON.stringify(tampered), "utf8");
    assert.equal(aiReviewMod.evaluateAiReviewReceipt(repoDir).status, "stale");
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("stop guard covers miniprogram UI assets, allows missing local review:ai when verify passes, blocks on local review blocker, allows read-only turns & subagents, and works via symlinked paths", async () => {
  const { receiptMod, stopGuardMod } = await loadModules();
  const repoDir = initTempGitRepo({ withGitHooks: true });
  const artDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-stop-art-"));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-stop-bin-"));
  const symDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-stop-sym-"));
  try {
    const allOkSteps = receiptMod.REQUIRED_VERIFY_STEPS.map((name) => ({ name, ok: true, durationMs: 10 }));

    // 1) Miniprogram .wxml/.wxss/app.json and admin .css count as production code
    assert.equal(stopGuardMod.isProdCodePath("packages/mp-weaver/pages/work/index.wxml"), true);
    assert.equal(stopGuardMod.isProdCodePath("packages/mp-weaver/pages/work/index.wxss"), true);
    assert.equal(stopGuardMod.isProdCodePath("packages/mp-weaver/app.json"), true);
    assert.equal(stopGuardMod.isProdCodePath("packages/admin/src/styles.css"), true);
    assert.equal(stopGuardMod.isProdCodePath("docs/guide.md"), false);
    assert.equal(stopGuardMod.isProdCodePath("package.json"), false);

    // 2) Turn snapshot + commit-before-stop allows missing local review:ai when verify passed,
    //    and still blocks if an explicit local review:ai receipt reports a blocker.
    const startHead = runGit(repoDir, ["rev-parse", "HEAD"]);
    assert.deepEqual(
      runJsonHook(TURN_HOOK_SCRIPT, {
        conversationId: "c1",
        cwd: repoDir,
        artifactDirectoryPath: artDir,
        invocationNum: 0,
      }),
      {},
    );

    writeRepoFile(repoDir, "packages/mp-weaver/pages/work/index.wxml", "<view>line</view>\n".repeat(40));
    writeRepoFile(repoDir, "packages/admin/src/styles.css", ".x { color: red; }\n".repeat(30));
    receiptMod.writeVerifyReceipt(repoDir, { steps: allOkSteps, startedAtMs: Date.now() - 100 });
    runGit(repoDir, ["add", "."]);
    const commitRes = spawnSync("git", ["commit", "-m", "ui update"], { cwd: repoDir, encoding: "utf8" });
    assert.equal(commitRes.status, 0, commitRes.stderr);

    assert.deepEqual(
      runJsonHook(STOP_HOOK_SCRIPT, {
        conversationId: "c1",
        cwd: repoDir,
        artifactDirectoryPath: artDir,
        terminationReason: "NO_TOOL_CALL",
      }),
      { decision: "allow" },
    );

    const blockAgy = createFakeAgyBinary(binDir, {
      exitCode: 0,
      stdout: JSON.stringify({
        status: "SUCCESS",
        structured_output: {
          summary: "blocker found",
          findings: [{
            severity: "blocker",
            scope: "introduced",
            category: "correctness",
            file: "packages/mp-weaver/pages/work/index.wxml",
            title: "broken layout",
            detail: "bad",
            suggestion: "fix",
          }],
        },
      }),
    });
    const blockReviewRes = spawnSync(
      process.execPath,
      [AI_REVIEW_SCRIPT, "--base", startHead.slice(0, 12), "--agy-bin", blockAgy, "--json"],
      { cwd: repoDir, encoding: "utf8" },
    );
    assert.equal(blockReviewRes.status, 1, blockReviewRes.stderr);
    const stopBlockedReview = runJsonHook(STOP_HOOK_SCRIPT, {
      conversationId: "c1",
      cwd: repoDir,
      artifactDirectoryPath: artDir,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.equal(stopBlockedReview.decision, "continue");
    assert.match(String(stopBlockedReview.reason), new RegExp(`--base ${startHead.slice(0, 12)}`));
    assert.match(String(stopBlockedReview.reason), /1 个 blocker/);

    const passAgy = createFakeAgyBinary(binDir, {
      exitCode: 0,
      stdout: JSON.stringify({ status: "SUCCESS", structured_output: { summary: "ok", findings: [] } }),
    });
    const reviewRes = spawnSync(
      process.execPath,
      [AI_REVIEW_SCRIPT, "--base", startHead.slice(0, 12), "--agy-bin", passAgy, "--json"],
      { cwd: repoDir, encoding: "utf8" },
    );
    assert.equal(reviewRes.status, 0, reviewRes.stderr);
    assert.deepEqual(
      runJsonHook(STOP_HOOK_SCRIPT, {
        conversationId: "c1",
        cwd: repoDir,
        artifactDirectoryPath: artDir,
        terminationReason: "NO_TOOL_CALL",
      }),
      { decision: "allow" },
    );

    // 3) Read-only user turn in already-dirty repo is allowed
    writeRepoFile(repoDir, "packages/cloud/src/dirty.ts", "export const x = 1;\n".repeat(70));
    runJsonHook(TURN_HOOK_SCRIPT, {
      conversationId: "c-ro",
      cwd: repoDir,
      artifactDirectoryPath: artDir,
      invocationNum: 0,
    });
    assert.deepEqual(
      runJsonHook(STOP_HOOK_SCRIPT, {
        conversationId: "c-ro",
        cwd: repoDir,
        artifactDirectoryPath: artDir,
        terminationReason: "NO_TOOL_CALL",
      }),
      { decision: "allow" },
    );

    // 4) Subagent transcript (SYSTEM_MESSAGE first line) in dirty repo is allowed
    const subTranscript = path.join(artDir, "subagent.jsonl");
    fs.writeFileSync(
      subTranscript,
      `${JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "subagent" })}\n`,
    );
    assert.deepEqual(
      runJsonHook(STOP_HOOK_SCRIPT, {
        cwd: repoDir,
        transcriptPath: subTranscript,
        terminationReason: "NO_TOOL_CALL",
      }),
      { decision: "allow" },
    );

    // 5) Symlinked script paths still execute main()
    const linkedRepo = path.join(symDir, "linked");
    fs.symlinkSync(ROOT, linkedRepo);
    const preSym = spawnSync(process.execPath, [path.join(linkedRepo, "scripts/hooks/pre-commit-verify-guard.mjs")], {
      input: JSON.stringify({ cwd: repoDir, toolCall: { name: "run_command", args: { CommandLine: 'git commit --no-verify -m "x"' } } }),
      encoding: "utf8",
    });
    assert.equal(preSym.status, 0);
    assert.equal((JSON.parse(preSym.stdout.trim()) as { decision?: string }).decision, "deny");

    const aiSym = spawnSync(process.execPath, [path.join(linkedRepo, "scripts/ai-review.mjs"), "--help"], {
      encoding: "utf8",
    });
    assert.equal(aiSym.status, 0);
    assert.match(aiSym.stdout, /Usage: node scripts\/ai-review\.mjs/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(artDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(symDir, { recursive: true, force: true });
  }
});

test("BP13-04: verify:changed classifies Tiers 0..3 accurately and neither verify:changed nor verify:fast ever writes verify receipts", async () => {
  const verifyChangedMod = (await import(pathToFileURL(path.join(ROOT, "scripts/verify-changed.mjs")).href)) as {
    classifyChangedFiles: (files: readonly string[]) => {
      tier: 0 | 1 | 2 | 3;
      pkg: string | null;
      reason: string;
      files: string[];
    };
    buildTierCommands: (
      classification: { tier: number; pkg: string | null; files: string[] },
      opts?: { rootDir?: string; explicitBase?: string | null; explicitFiles?: string[] | null },
    ) => Array<{ label: string; bin: string; args: string[] }>;
  };

  assert.equal(verifyChangedMod.classifyChangedFiles([]).tier, 0);
  assert.equal(verifyChangedMod.classifyChangedFiles(["README.md", "docs/01-项目意图.md"]).tier, 0);
  assert.equal(verifyChangedMod.classifyChangedFiles(["design/weaver-card.html", "docs/note.md"]).tier, 1);
  assert.equal(verifyChangedMod.classifyChangedFiles(["docs/preview/demo.html"]).tier, 1);

  const cloudTier = verifyChangedMod.classifyChangedFiles(["packages/cloud/src/services/dispatch.ts"]);
  assert.equal(cloudTier.tier, 2);
  assert.equal(cloudTier.pkg, "cloud");
  const cloudCmds = verifyChangedMod.buildTierCommands(cloudTier, { rootDir: ROOT }).map((c) => c.label);
  assert.ok(cloudCmds.includes("oxlint:cloud"));
  assert.ok(cloudCmds.includes("tsc:tsconfig.json"));
  assert.ok(cloudCmds.includes("ts7-semantic-guards"));
  assert.ok(cloudCmds.includes("test:cloud"));

  const wsTier = verifyChangedMod.classifyChangedFiles(["packages/workstation/src/stateStore.ts"]);
  assert.equal(wsTier.tier, 2);
  assert.equal(wsTier.pkg, "workstation");
  const wsCmds = verifyChangedMod.buildTierCommands(wsTier, { rootDir: ROOT }).map((c) => c.label);
  assert.ok(wsCmds.includes("tsc:packages/workstation/tsconfig.json"));
  assert.ok(wsCmds.includes("tsc:packages/workstation/tsconfig.inpage.json"));

  const weaverTier = verifyChangedMod.classifyChangedFiles(["packages/mp-weaver/utils/cloud.ts"]);
  assert.equal(weaverTier.tier, 2);
  assert.equal(weaverTier.pkg, "mp-weaver");
  const weaverCmds = verifyChangedMod.buildTierCommands(weaverTier, { rootDir: ROOT }).map((c) => c.label);
  assert.ok(weaverCmds.includes("tsc:packages/mp-weaver/tsconfig.json"));
  assert.ok(weaverCmds.includes("tsc:packages/mp-weaver/tsconfig.test.json"));

  assert.equal(verifyChangedMod.classifyChangedFiles(["packages/shared/src/schemas.ts"]).tier, 3);
  assert.equal(verifyChangedMod.classifyChangedFiles(["scripts/check-contract-compat.mjs"]).tier, 3);
  assert.equal(verifyChangedMod.classifyChangedFiles(["formal/dispatch-reship/DispatchReship.tla"]).tier, 3);
  assert.equal(verifyChangedMod.classifyChangedFiles([".github/workflows/verify.yml"]).tier, 3);
  assert.equal(verifyChangedMod.classifyChangedFiles(["package.json"]).tier, 3);
  assert.equal(
    verifyChangedMod.classifyChangedFiles([
      "packages/cloud/src/services/dispatch.ts",
      "packages/admin/src/console.js",
    ]).tier,
    3,
  );

  const verifyFastSrc = fs.readFileSync(path.join(ROOT, "scripts/run-verify-fast.mjs"), "utf8");
  const verifyChangedSrc = fs.readFileSync(path.join(ROOT, "scripts/verify-changed.mjs"), "utf8");
  assert.doesNotMatch(verifyFastSrc, /\bwriteVerifyReceipt\b|wxtz-verify-receipt\.json/);
  assert.doesNotMatch(verifyChangedSrc, /\bwriteVerifyReceipt\b|wxtz-verify-receipt\.json/);

  const tmpRepo = initTempGitRepo({ withGitHooks: false });
  try {
    fs.mkdirSync(path.join(tmpRepo, "scripts"), { recursive: true });
    for (const rel of [
      "scripts/verify-changed.mjs",
      "scripts/run-verify-fast.mjs",
      "scripts/verify-receipt.mjs",
      "scripts/diff-base.mjs",
      "scripts/guard-env.mjs",
      "scripts/check-html-preview.mjs",
    ]) {
      fs.copyFileSync(path.join(ROOT, rel), path.join(tmpRepo, rel));
    }
    fs.mkdirSync(path.join(tmpRepo, "scripts/audit"), { recursive: true });
    for (const rel of ["scripts/audit/test-hygiene.mjs", "scripts/audit/js-lexer.mjs"]) {
      fs.copyFileSync(path.join(ROOT, rel), path.join(tmpRepo, rel));
    }
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(tmpRepo, "node_modules"), "dir");
    fs.symlinkSync(path.join(ROOT, ".agents"), path.join(tmpRepo, ".agents"), "dir");
    writeRepoFile(
      tmpRepo,
      "package.json",
      JSON.stringify({
        name: "tmp-fast-verify",
        private: true,
        type: "module",
        scripts: {
          "guard:env": "node -e \"process.exit(0)\"",
          "check:contract-compat": "node -e \"process.exit(0)\"",
          lint: "node -e \"process.exit(0)\"",
          typecheck: "node -e \"process.exit(0)\"",
          "check:formal-drift": "node -e \"process.exit(0)\"",
        },
      }),
    );
    writeRepoFile(
      tmpRepo,
      "design/sample.html",
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover"><title>Demo</title><style>button { touch-action: manipulation; }</style></head><body><main><button type="button">ok</button></main></body></html>\n',
    );
    runGit(tmpRepo, ["add", "."]);
    runGit(tmpRepo, ["commit", "-m", "chore: setup verify-changed fixture"]);

    const localDevReceipt = path.join(tmpRepo, ".local-dev/verify-receipt.json");
    const gitVerifyReceipt = path.join(tmpRepo, ".git/wxtz-verify-receipt.json");

    const tier0Run = spawnSync(
      process.execPath,
      [path.join(tmpRepo, "scripts/verify-changed.mjs"), "--json", "docs/notes.md"],
      { cwd: tmpRepo, encoding: "utf8" },
    );
    assert.equal(tier0Run.status, 0, tier0Run.stderr || tier0Run.stdout);
    const tier0Parsed = JSON.parse(tier0Run.stdout) as { ok: boolean; tier: number; durationMs: number };
    assert.equal(tier0Parsed.ok, true);
    assert.equal(tier0Parsed.tier, 0);
    assert.equal(fs.existsSync(localDevReceipt), false);
    assert.equal(fs.existsSync(gitVerifyReceipt), false);

    const tier1Run = spawnSync(
      process.execPath,
      [path.join(tmpRepo, "scripts/verify-changed.mjs"), "--json", "design/sample.html"],
      { cwd: tmpRepo, encoding: "utf8" },
    );
    assert.equal(tier1Run.status, 0, tier1Run.stderr || tier1Run.stdout);
    const tier1Parsed = JSON.parse(tier1Run.stdout) as { ok: boolean; tier: number };
    assert.equal(tier1Parsed.ok, true);
    assert.equal(tier1Parsed.tier, 1);
    assert.equal(fs.existsSync(localDevReceipt), false);
    assert.equal(fs.existsSync(gitVerifyReceipt), false);

    const fastRun = spawnSync(process.execPath, [path.join(tmpRepo, "scripts/run-verify-fast.mjs")], {
      cwd: tmpRepo,
      encoding: "utf8",
    });
    assert.equal(fastRun.status, 0, fastRun.stderr || fastRun.stdout);
    assert.equal(fs.existsSync(localDevReceipt), false);
    assert.equal(fs.existsSync(gitVerifyReceipt), false);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

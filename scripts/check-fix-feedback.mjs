#!/usr/bin/env node
/**
 * Red-then-green regression feedback gate for `fix:` / `fix(...):` PRs.
 *
 * Ensures every fix PR:
 *   1. Adds or modifies at least one executable test file.
 *   2. Passes all changed test files on HEAD (green).
 *   3. Fails at least one changed test file when overlaid onto a temporary detached
 *      git worktree at `WXTZ_DIFF_BASE` / `--base` (red on old production code).
 *
 * Usage:
 *   node scripts/check-fix-feedback.mjs
 *   node scripts/check-fix-feedback.mjs --title "fix(x): ..." --base origin/main
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { isFixPrTitle } from "./check-pr-metadata.mjs";
import { collectChangedRepoFiles, resolveDiffBase } from "./diff-base.mjs";
import { evaluateTestRun } from "./run-tests.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE_PACKAGES = ["shared", "cloud", "admin", "mp-buyer", "mp-weaver", "workstation"];

const JS_TEST_FILE_RE = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.(?:[cm]?[jt]sx?))$/;
const PY_TEST_FILE_RE = /(?:^|\/)test_[^/]+\.py$/;
const TEST_DIR_SEGMENT_RE = /(?:^|\/)(?:__tests__|__repro__)\//;

export function isTestFile(relPath) {
  const norm = String(relPath ?? "").replace(/\\/g, "/");
  return JS_TEST_FILE_RE.test(norm) || PY_TEST_FILE_RE.test(norm);
}

export function isTestSupportFile(relPath) {
  const norm = String(relPath ?? "").replace(/\\/g, "/");
  return isTestFile(norm) || TEST_DIR_SEGMENT_RE.test(norm);
}

function linkWorktreeNodeModules(sourceRoot, worktreeRoot) {
  const srcNm = path.join(sourceRoot, "node_modules");
  if (!fs.existsSync(srcNm)) return;

  const dstNm = path.join(worktreeRoot, "node_modules");
  fs.mkdirSync(dstNm, { recursive: true });
  for (const entry of fs.readdirSync(srcNm)) {
    if (entry === "@wxtz") continue;
    const target = path.join(srcNm, entry);
    const linkPath = path.join(dstNm, entry);
    if (!fs.existsSync(linkPath)) {
      fs.symlinkSync(target, linkPath, "dir");
    }
  }

  const scopeDir = path.join(dstNm, "@wxtz");
  fs.mkdirSync(scopeDir, { recursive: true });
  for (const pkg of WORKSPACE_PACKAGES) {
    const pkgDir = path.join(worktreeRoot, "packages", pkg);
    if (!fs.existsSync(pkgDir)) continue;
    const relTarget = path.relative(scopeDir, pkgDir);
    fs.symlinkSync(relTarget, path.join(scopeDir, pkg), "dir");
  }

  // Re-link any nested packages/<pkg>/node_modules/@wxtz/* to the base worktree itself
  for (const pkg of WORKSPACE_PACKAGES) {
    const srcPkgScope = path.join(sourceRoot, "packages", pkg, "node_modules", "@wxtz");
    if (!fs.existsSync(srcPkgScope)) continue;
    const dstPkgScope = path.join(worktreeRoot, "packages", pkg, "node_modules", "@wxtz");
    fs.mkdirSync(dstPkgScope, { recursive: true });
    for (const dep of fs.readdirSync(srcPkgScope)) {
      const depDir = path.join(worktreeRoot, "packages", dep);
      if (!fs.existsSync(depDir)) continue;
      const relTarget = path.relative(dstPkgScope, depDir);
      fs.symlinkSync(relTarget, path.join(dstPkgScope, dep), "dir");
    }
  }
}

function overlayFilesFromHead(sourceRoot, worktreeRoot, relPaths) {
  for (const rel of relPaths) {
    const src = path.join(sourceRoot, rel);
    const dst = path.join(worktreeRoot, rel);
    if (!fs.existsSync(src)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function runNodeTestFile(cwd, relFile) {
  const tapFile = path.join(
    os.tmpdir(),
    `wxtz-fixfb-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tap`,
  );
  try {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const res = spawnSync(
      process.execPath,
      ["--test", "--test-reporter=tap", `--test-reporter-destination=${tapFile}`, relFile],
      { cwd, env: childEnv, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    const tapText = fs.existsSync(tapFile) ? fs.readFileSync(tapFile, "utf8") : "";
    const verdict = evaluateTestRun(res.status ?? 1, tapText);
    const stderr = String(res.stderr ?? "").trim();
    const spawnErr = res.error ? String(res.error.message ?? res.error) : "";
    const hasFailure =
      !verdict.ok &&
      !spawnErr &&
      ((verdict.summary.fail ?? 0) > 0 ||
        (verdict.summary.cancelled ?? 0) > 0 ||
        (res.status ?? 0) !== 0);
    return {
      file: relFile,
      runner: "node",
      ok: verdict.ok && !spawnErr,
      failed: hasFailure,
      status: res.status ?? 1,
      summary: verdict.summary,
      detail: spawnErr || verdict.reasons.join("; ") || stderr.slice(0, 400),
      spawnError: spawnErr || null,
    };
  } finally {
    if (fs.existsSync(tapFile)) fs.unlinkSync(tapFile);
  }
}

function runPythonTestFile(cwd, relFile) {
  const res = spawnSync("python3", ["-m", "unittest", relFile], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  const ranMatch = /Ran\s+(\d+)\s+test/.exec(combined);
  const ranCount = ranMatch ? Number(ranMatch[1]) : 0;
  const spawnErr = res.error ? String(res.error.message ?? res.error) : "";
  const ok = !spawnErr && res.status === 0 && ranCount > 0;
  return {
    file: relFile,
    runner: "python",
    ok,
    failed: !spawnErr && res.status !== 0,
    status: res.status ?? 1,
    summary: { ran: ranCount },
    detail: spawnErr || combined.trim().slice(-400),
    spawnError: spawnErr || null,
  };
}

function runSingleTestFile(cwd, relFile) {
  if (PY_TEST_FILE_RE.test(relFile)) return runPythonTestFile(cwd, relFile);
  return runNodeTestFile(cwd, relFile);
}

function runChangedTests(cwd, testFiles) {
  return testFiles.map((file) => runSingleTestFile(cwd, file));
}

export function checkFixFeedback({
  repoRoot = ROOT,
  title,
  explicitBase = null,
  env = process.env,
}) {
  const cleanTitle = String(title ?? "").trim();
  if (!isFixPrTitle(cleanTitle)) {
    return {
      ok: true,
      skipped: true,
      reason: `PR title "${cleanTitle}" is not fix:/fix(...): — skipping red-then-green gate.`,
      testFiles: [],
      errors: [],
    };
  }

  const baseInfo = resolveDiffBase(repoRoot, { explicitBase, env });
  if (!baseInfo.base) {
    return {
      ok: false,
      skipped: false,
      reason: "Unable to resolve diff base for fix: PR feedback check.",
      testFiles: [],
      errors: [
        "Cannot resolve merge-base commit for `fix:` PR. Pass `--base <ref>` or set `WXTZ_DIFF_BASE`.",
      ],
    };
  }

  const changed = collectChangedRepoFiles(repoRoot, {
    explicitBase: baseInfo.base,
    env,
    includeDeleted: false,
  });
  const testFiles = changed.files.filter(isTestFile);
  const supportFiles = changed.files.filter(isTestSupportFile);

  if (testFiles.length === 0) {
    return {
      ok: false,
      skipped: false,
      base: baseInfo.base,
      testFiles: [],
      errors: [
        `PR "${cleanTitle}" is a fix: PR but modifies/adds 0 test files in ${changed.scope}. Add a regression test that fails on base (${baseInfo.base.slice(0, 7)}) and passes on HEAD.`,
      ],
    };
  }

  // 1) All changed test files must pass on HEAD
  const headResults = runChangedTests(repoRoot, testFiles);
  const headFailures = headResults.filter((r) => !r.ok);
  if (headFailures.length > 0) {
    return {
      ok: false,
      skipped: false,
      base: baseInfo.base,
      testFiles,
      headResults,
      baseResults: [],
      errors: headFailures.map(
        (f) => `Test failed on HEAD (${f.file}, exit=${f.status}): ${f.detail}`,
      ),
    };
  }

  // 2) Overlay changed test files onto a temporary detached worktree of BASE production code
  const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-fix-feedback-"));
  const worktreeDir = path.join(tmpParent, "base-wt");
  let baseResults = [];
  try {
    execFileSync("git", ["worktree", "add", "--detach", "--quiet", worktreeDir, baseInfo.base], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    linkWorktreeNodeModules(repoRoot, worktreeDir);
    overlayFilesFromHead(repoRoot, worktreeDir, supportFiles);
    baseResults = runChangedTests(worktreeDir, testFiles);
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      base: baseInfo.base,
      testFiles,
      headResults,
      baseResults: [],
      errors: [
        `Failed to create/run base worktree at ${baseInfo.base.slice(0, 7)}: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  } finally {
    try {
      execFileSync("git", ["worktree", "remove", "--force", worktreeDir], {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      // Best-effort git worktree metadata cleanup before removing temp dir
    }
    fs.rmSync(tmpParent, { recursive: true, force: true });
  }

  const spawnErrors = baseResults.filter((r) => r.spawnError);
  if (spawnErrors.length > 0) {
    return {
      ok: false,
      skipped: false,
      base: baseInfo.base,
      testFiles,
      headResults,
      baseResults,
      errors: spawnErrors.map((e) => `Failed to invoke test runner on base (${e.file}): ${e.spawnError}`),
    };
  }

  const baseFailures = baseResults.filter((r) => r.failed);
  if (baseFailures.length === 0) {
    return {
      ok: false,
      skipped: false,
      base: baseInfo.base,
      testFiles,
      headResults,
      baseResults,
      errors: [
        `Invalid regression test(s): all ${testFiles.length} test file(s) (${testFiles.join(", ")}) PASSED on old base code (${baseInfo.base.slice(0, 7)}). A fix: PR must include at least one test that fails (red) on base and passes (green) on HEAD.`,
      ],
    };
  }

  return {
    ok: true,
    skipped: false,
    base: baseInfo.base,
    testFiles,
    headResults,
    baseResults,
    redOnBaseFiles: baseFailures.map((r) => r.file),
    errors: [],
  };
}

export function resolveEventPrTitle(env = process.env) {
  if (typeof env.PR_TITLE === "string" && env.PR_TITLE.trim()) return env.PR_TITLE.trim();
  const eventPath = env.GITHUB_EVENT_PATH;
  if (eventPath && fs.existsSync(eventPath)) {
    let ev;
    try {
      ev = JSON.parse(fs.readFileSync(eventPath, "utf8"));
    } catch (err) {
      throw new Error(
        `Unable to parse GITHUB_EVENT_PATH (${eventPath}) JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (ev?.pull_request?.title) return String(ev.pull_request.title).trim();
  }
  return "";
}

function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        title: { type: "string" },
        base: { type: "string" },
        "repo-root": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (err) {
    console.error(`[check:fix-feedback] Invalid CLI arguments: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  let title = parsed.values.title;
  if (title === undefined) {
    try {
      title = resolveEventPrTitle(process.env);
    } catch (err) {
      console.error(`[check:fix-feedback] FAILED — ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }
  if (!title) {
    const isCiPr =
      Boolean(process.env.CI || process.env.GITHUB_ACTIONS) &&
      process.env.GITHUB_EVENT_NAME === "pull_request";
    if (isCiPr) {
      console.error(
        "[check:fix-feedback] FAILED — unable to resolve PR title in CI pull_request event (set PR_TITLE or provide valid GITHUB_EVENT_PATH).",
      );
      process.exit(1);
    }
    console.log("[check:fix-feedback] SKIP — no PR title provided (pass --title or set PR_TITLE / GITHUB_EVENT_PATH).");
    return;
  }

  const explicitBase =
    parsed.values.base ??
    (typeof process.env.WXTZ_DIFF_BASE === "string" && process.env.WXTZ_DIFF_BASE.trim()
      ? process.env.WXTZ_DIFF_BASE.trim()
      : null);
  const repoRoot = parsed.values["repo-root"] ? path.resolve(parsed.values["repo-root"]) : ROOT;

  const result = checkFixFeedback({ repoRoot, title, explicitBase, env: process.env });
  if (result.skipped) {
    console.log(`[check:fix-feedback] SKIP — ${result.reason}`);
    return;
  }
  if (!result.ok) {
    console.error("[check:fix-feedback] FAILED:");
    for (const err of result.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(
    `[check:fix-feedback] OK — ${result.redOnBaseFiles.length}/${result.testFiles.length} test file(s) failed (red) on base ${result.base.slice(0, 7)} and all passed (green) on HEAD (${result.redOnBaseFiles.join(", ")}).`,
  );
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main();

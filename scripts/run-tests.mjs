#!/usr/bin/env node
/**
 * Strict test runner for `npm run test`.
 * Runs `node --test` across the exact same recursive file set as `test-hygiene.mjs`
 * and FAILS CLOSED if ANY test or suite is skipped, todo, cancelled, only-marked, failed, or if zero tests ran.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { walkTestFiles } from "./audit/test-hygiene.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function parseTapSummary(tapText) {
  const readNum = (key) => {
    const matches = [...tapText.matchAll(new RegExp(`^#\\s+${key}\\s+(\\d+)\\s*$`, "gm"))];
    if (matches.length === 0) return null;
    return Number(matches[matches.length - 1][1]);
  };
  // Match BOTH top-level AND indented subtest / nested describe / suite `# SKIP` and `# TODO` TAP lines
  const skippedLines = [...tapText.matchAll(/^\s*(?:ok|not ok)\s+\d+\s+-\s+(.+?#\s*(?:SKIP|TODO).*)$/gm)].map((m) =>
    m[1].trim(),
  );
  // Match Node 22 TAP diagnostic when `.only` / `only()` is used without `--test-only`
  const onlyDiagnostics = [...tapText.matchAll(/^\s*#\s+.*'only'.*--test-only.*$/gm)].map((m) => m[0].trim());
  return {
    tests: readNum("tests"),
    pass: readNum("pass"),
    fail: readNum("fail"),
    cancelled: readNum("cancelled"),
    skipped: readNum("skipped"),
    todo: readNum("todo"),
    skippedLines,
    onlyDiagnostics,
  };
}

export function evaluateTestRun(exitCode, tapText) {
  const summary = parseTapSummary(tapText);
  const reasons = [];
  if (exitCode !== 0) reasons.push(`node --test exited with status ${exitCode}`);
  if (summary.tests === null || summary.pass === null) {
    reasons.push("Missing TAP test summary footer (runner aborted or produced no test output)");
  } else {
    if (summary.pass <= 0) reasons.push(`Expected >=1 passing test, got pass=${summary.pass}`);
    if ((summary.fail ?? 0) > 0) reasons.push(`fail=${summary.fail}`);
    if ((summary.cancelled ?? 0) > 0) reasons.push(`cancelled=${summary.cancelled}`);
    if ((summary.skipped ?? 0) > 0 || summary.skippedLines.length > 0) {
      reasons.push(
        `skipped=${summary.skipped ?? 0} (skippedLines=${summary.skippedLines.length}) — FORBIDDEN: never skip tests/suites/subtests in __tests__/; move unfixed repros to __repro__/${summary.skippedLines.length ? `\n    Skipped/TODO entries:\n      - ${summary.skippedLines.join("\n      - ")}` : ""}`,
      );
    }
    if ((summary.todo ?? 0) > 0) {
      reasons.push(`todo=${summary.todo} (FORBIDDEN — never leave todo tests in __tests__/)`);
    }
    if (summary.onlyDiagnostics.length > 0) {
      reasons.push(
        `only=${summary.onlyDiagnostics.length} (FORBIDDEN — never commit .only / only() in __tests__/)\n    Diagnostics:\n      - ${summary.onlyDiagnostics.join("\n      - ")}`,
      );
    }
  }
  return { ok: reasons.length === 0, summary, reasons };
}

function collectDefaultTestFiles() {
  return walkTestFiles(ROOT).map((abs) => path.relative(ROOT, abs));
}

export function runStrictTests(testFiles, opts = {}) {
  const cwd = opts.cwd ?? ROOT;
  const tapFile = path.join(os.tmpdir(), `wxtz-test-tap-${process.pid}-${Date.now()}.tap`);
  try {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const res = spawnSync(
      process.execPath,
      [
        "--test",
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        "--test-reporter=tap",
        `--test-reporter-destination=${tapFile}`,
        ...testFiles,
      ],
      { cwd, env: childEnv, stdio: opts.quiet ? ["ignore", "pipe", "pipe"] : "inherit", encoding: "utf8" },
    );
    const tapText = fs.existsSync(tapFile) ? fs.readFileSync(tapFile, "utf8") : "";
    const verdict = evaluateTestRun(res.status ?? 1, tapText);
    return { ...verdict, exitCode: res.status ?? 1, tapText };
  } finally {
    if (fs.existsSync(tapFile)) fs.unlinkSync(tapFile);
  }
}

function main() {
  const cliFiles = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  const files = cliFiles.length > 0 ? cliFiles : collectDefaultTestFiles();
  const verdict = runStrictTests(files);
  if (!verdict.ok) {
    console.error("\n[test] FAILED strict test-runner gate:");
    for (const r of verdict.reasons) console.error(`  - ${r}`);
    process.exit(1);
  }
  process.exit(0);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}

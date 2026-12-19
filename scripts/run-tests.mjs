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

const SERIAL_IN_TREE_PROBE_TEST_RE =
  /(?:^|[\\/])(?:wave2b_t11b_inpage_dom_types|wave2b_t12c_admin_contract_types|wave2c_t13_bypass_range_gate12|wave4b_formal_and_bypass_fidelity)\.test\.ts$/;

function runSingleBatch(batchFiles, opts = {}, extraNodeArgs = []) {
  const cwd = opts.cwd ?? ROOT;
  const tapFile = path.join(os.tmpdir(), `wxtz-test-tap-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tap`);
  try {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const res = spawnSync(
      process.execPath,
      [
        "--test",
        ...extraNodeArgs,
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        "--test-reporter=tap",
        `--test-reporter-destination=${tapFile}`,
        ...batchFiles,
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

export function runStrictTests(testFiles, opts = {}) {
  const serialFiles = testFiles.filter((f) => SERIAL_IN_TREE_PROBE_TEST_RE.test(f));
  const parallelFiles = testFiles.filter((f) => !SERIAL_IN_TREE_PROBE_TEST_RE.test(f));
  if (serialFiles.length === 0 || parallelFiles.length === 0) {
    const extraArgs = serialFiles.length > 1 ? ["--test-concurrency=1"] : [];
    return runSingleBatch(testFiles, opts, extraArgs);
  }

  const first = runSingleBatch(parallelFiles, opts);
  const second = runSingleBatch(serialFiles, opts, ["--test-concurrency=1"]);
  const addNums = (a, b) => (a === null || b === null ? null : a + b);
  const summary = {
    tests: addNums(first.summary.tests, second.summary.tests),
    pass: addNums(first.summary.pass, second.summary.pass),
    fail: addNums(first.summary.fail, second.summary.fail),
    cancelled: addNums(first.summary.cancelled, second.summary.cancelled),
    skipped: addNums(first.summary.skipped, second.summary.skipped),
    todo: addNums(first.summary.todo, second.summary.todo),
    skippedLines: [...first.summary.skippedLines, ...second.summary.skippedLines],
    onlyDiagnostics: [...first.summary.onlyDiagnostics, ...second.summary.onlyDiagnostics],
  };
  const reasons = [...first.reasons, ...second.reasons];
  const exitCode = first.exitCode !== 0 ? first.exitCode : second.exitCode;
  return {
    ok: first.ok && second.ok,
    summary,
    reasons,
    exitCode,
    tapText: `${first.tapText}\n${second.tapText}`,
  };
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

#!/usr/bin/env node
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeWorktreeState,
  isMainModule,
  resolveCommitSha,
  resolveGitToplevel,
} from "./verify-receipt.mjs";

export const AI_REVIEW_RECEIPT_REL_PATH = ".local-dev/ai-review-receipt.json";
export const AI_REVIEW_RECEIPT_SCHEMA_VERSION = 2;

const DEFAULT_TIMEOUT = "180s";
const DEFAULT_EFFORT = "low";
const DEFAULT_MAX_DIFF_BYTES = 60000;
const MAX_SINGLE_UNTRACKED_BYTES = 24000;

const VALID_SEVERITIES = new Set(["blocker", "warning"]);
const VALID_REVIEW_STATUSES = new Set(["pass", "warn", "block"]);
const VALID_CATEGORIES = new Set([
  "security",
  "correctness",
  "data-integrity",
  "ux-copy",
  "test-or-docs",
  "other",
]);

function readFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (value === undefined || value.length === 0 || value.startsWith("-")) {
    throw new Error(`Missing or invalid value for ${flagName}`);
  }
  return value;
}

function readInlineFlagValue(arg, prefix, flagName) {
  const value = arg.slice(prefix.length);
  if (value.length === 0 || (flagName === "--base" && value.startsWith("-"))) {
    throw new Error(`Invalid value for ${flagName}`);
  }
  return value;
}

export function parseCliArgs(argv) {
  const opts = {
    cached: false,
    base: null,
    model: process.env.AI_REVIEW_MODEL || null,
    effort: process.env.AI_REVIEW_EFFORT || DEFAULT_EFFORT,
    timeout: DEFAULT_TIMEOUT,
    maxDiffBytes: DEFAULT_MAX_DIFF_BYTES,
    json: false,
    agyBin: process.env.AI_REVIEW_AGY_BIN || "agy",
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--cached" || arg === "--staged") {
      opts.cached = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--base") {
      opts.base = readFlagValue(argv, i, "--base");
      i += 1;
    } else if (arg.startsWith("--base=")) {
      opts.base = readInlineFlagValue(arg, "--base=", "--base");
    } else if (arg === "--model") {
      opts.model = readFlagValue(argv, i, "--model");
      i += 1;
    } else if (arg.startsWith("--model=")) {
      opts.model = readInlineFlagValue(arg, "--model=", "--model");
    } else if (arg === "--effort") {
      opts.effort = readFlagValue(argv, i, "--effort");
      i += 1;
    } else if (arg.startsWith("--effort=")) {
      opts.effort = readInlineFlagValue(arg, "--effort=", "--effort");
    } else if (arg === "--timeout") {
      opts.timeout = readFlagValue(argv, i, "--timeout");
      i += 1;
    } else if (arg.startsWith("--timeout=")) {
      opts.timeout = readInlineFlagValue(arg, "--timeout=", "--timeout");
    } else if (arg === "--max-diff-bytes") {
      const rawNum = readFlagValue(argv, i, "--max-diff-bytes");
      i += 1;
      const parsed = Number(rawNum);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --max-diff-bytes value: ${rawNum}`);
      }
      opts.maxDiffBytes = parsed;
    } else if (arg.startsWith("--max-diff-bytes=")) {
      const rawNum = arg.slice("--max-diff-bytes=".length);
      const parsed = Number(rawNum);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --max-diff-bytes value: ${rawNum}`);
      }
      opts.maxDiffBytes = parsed;
    } else if (arg === "--agy-bin") {
      opts.agyBin = readFlagValue(argv, i, "--agy-bin");
      i += 1;
    } else if (arg.startsWith("--agy-bin=")) {
      opts.agyBin = readInlineFlagValue(arg, "--agy-bin=", "--agy-bin");
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (opts.cached && opts.base !== null) {
    throw new Error("Cannot combine --cached/--staged with --base");
  }

  return opts;
}

function runGit(rootDir, args) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function hasGitHead(rootDir) {
  try {
    runGit(rootDir, ["rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

export function sliceUtf8Safe(buf, maxBytes) {
  if (buf.length <= maxBytes) {
    return buf.toString("utf8");
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function collectUntrackedContext(rootDir) {
  const rawList = runGit(rootDir, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const relPaths = rawList.split("\0").filter((p) => p.length > 0).sort();
  if (relPaths.length === 0) {
    return { summaryLines: [], diffChunks: [] };
  }

  const summaryLines = [];
  const diffChunks = [];
  for (const relPath of relPaths) {
    summaryLines.push(`A\t${relPath} (untracked)`);
    const absPath = path.join(rootDir, relPath);
    let st;
    try {
      st = fs.lstatSync(absPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      diffChunks.push(`diff --git a/${relPath} b/${relPath}\nnew file (symlink -> ${fs.readlinkSync(absPath)})\n`);
      continue;
    }
    if (!st.isFile()) continue;

    const buf = fs.readFileSync(absPath);
    const sample = buf.subarray(0, Math.min(buf.length, 8192));
    if (sample.includes(0)) {
      diffChunks.push(`diff --git a/${relPath} b/${relPath}\nBinary file (${buf.length} bytes) omitted\n`);
      continue;
    }

    const text = sliceUtf8Safe(buf, MAX_SINGLE_UNTRACKED_BYTES);
    const prefixed = text
      .split("\n")
      .map((line) => `+${line}`)
      .join("\n");
    const suffix =
      buf.length > MAX_SINGLE_UNTRACKED_BYTES
        ? `\n... [untracked file truncated at ${MAX_SINGLE_UNTRACKED_BYTES}/${buf.length} bytes]\n`
        : "\n";
    diffChunks.push(`diff --git a/${relPath} b/${relPath}\nnew file\n--- /dev/null\n+++ b/${relPath}\n${prefixed}${suffix}`);
  }

  return { summaryLines, diffChunks };
}

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text, "utf8");
  const totalBytes = buf.length;
  if (totalBytes <= maxBytes) {
    return { diffText: text, truncated: false, totalBytes };
  }
  let sliced = sliceUtf8Safe(buf, maxBytes);
  const lastNewline = sliced.lastIndexOf("\n");
  if (lastNewline > Math.floor(sliced.length * 0.5)) {
    sliced = sliced.slice(0, lastNewline);
  }
  const notice = `\n\n[diff truncated at ${maxBytes} bytes of ${totalBytes} total bytes; full changed-files summary is preserved above]`;
  return {
    diffText: `${sliced}${notice}`,
    truncated: true,
    totalBytes,
  };
}

export function collectDiffContext(rootDir, opts = {}) {
  const maxDiffBytes = opts.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const summaryParts = [];
  const diffParts = [];
  let scopeLabel = "working-tree (HEAD + untracked)";

  if (opts.cached && opts.base !== undefined && opts.base !== null) {
    throw new Error("Cannot combine cached mode with base ref");
  }

  if (opts.cached) {
    scopeLabel = "staged (--cached)";
    const stat = runGit(rootDir, ["diff", "--cached", "--name-status"]).trim();
    const diff = runGit(rootDir, ["diff", "--cached", "--no-color"]);
    if (stat) summaryParts.push(stat);
    if (diff.trim()) diffParts.push(diff);
  } else if (opts.base !== undefined && opts.base !== null) {
    const baseRef = String(opts.base).trim();
    if (!baseRef || baseRef.startsWith("-")) {
      throw new Error(`Invalid --base ref: ${String(opts.base)}`);
    }
    const resolvedBase = resolveCommitSha(rootDir, baseRef);
    if (!resolvedBase) {
      throw new Error(`Unable to resolve --base commit ref: ${baseRef}`);
    }
    scopeLabel = `base (${baseRef}...HEAD)`;
    const baseStat = runGit(rootDir, ["diff", "--name-status", `${resolvedBase}...HEAD`]).trim();
    const baseDiff = runGit(rootDir, ["diff", "--no-color", `${resolvedBase}...HEAD`]);
    if (baseStat) summaryParts.push(baseStat);
    if (baseDiff.trim()) diffParts.push(baseDiff);

    const dirtyStat = hasGitHead(rootDir) ? runGit(rootDir, ["diff", "--name-status", "HEAD"]).trim() : "";
    const dirtyDiff = hasGitHead(rootDir) ? runGit(rootDir, ["diff", "--no-color", "HEAD"]) : "";
    const untracked = collectUntrackedContext(rootDir);
    if (dirtyStat || untracked.summaryLines.length > 0) {
      scopeLabel = `base (${baseRef}...HEAD + dirty working tree)`;
      const wtLines = [dirtyStat, ...untracked.summaryLines].filter(Boolean).join("\n");
      if (wtLines) summaryParts.push(`# Uncommitted working tree changes\n${wtLines}`);
      const wtDiff = [dirtyDiff.trim(), ...untracked.diffChunks].filter(Boolean).join("\n");
      if (wtDiff) diffParts.push(`# Uncommitted working tree diff\n${wtDiff}`);
    }
  } else {
    const headExists = hasGitHead(rootDir);
    const trackedStat = headExists
      ? runGit(rootDir, ["diff", "--name-status", "HEAD"]).trim()
      : runGit(rootDir, ["diff", "--cached", "--name-status"]).trim();
    const trackedDiff = headExists
      ? runGit(rootDir, ["diff", "--no-color", "HEAD"])
      : runGit(rootDir, ["diff", "--cached", "--no-color"]);
    const untracked = collectUntrackedContext(rootDir);

    if (trackedStat) summaryParts.push(trackedStat);
    if (untracked.summaryLines.length > 0) summaryParts.push(untracked.summaryLines.join("\n"));
    if (trackedDiff.trim()) diffParts.push(trackedDiff);
    if (untracked.diffChunks.length > 0) diffParts.push(untracked.diffChunks.join("\n"));
  }

  const filesSummary = summaryParts.join("\n").trim();
  const rawDiff = diffParts.join("\n").trim();
  const hasChanges = filesSummary.length > 0 || rawDiff.length > 0;
  const { diffText, truncated, totalBytes } = truncateUtf8(rawDiff, maxDiffBytes);

  return {
    hasChanges,
    scopeLabel,
    filesSummary,
    diffText,
    truncated,
    totalBytes,
  };
}

export function buildReviewPrompt(diffContext) {
  const touchesWeaverUi =
    /(?:^|\n)[A-Z][0-9]*\t(?:[^\t\n]*\t)?(?:packages\/mp-(?:weaver|buyer)\/|design\/)/m.test(diffContext.filesSummary);
  const touchesAdminOrRouter =
    /(?:^|\n)[A-Z][0-9]*\t(?:[^\t\n]*\t)?(?:packages\/admin\/|packages\/cloud\/src\/runtime\/router\.ts)/m.test(
      diffContext.filesSummary,
    );

  const focusLines = [
    "1. Security & auth: role checks, webhook signature/replay verification, accidental secrets or credentials.",
    "2. Core invariants: double-entry ledger balance, order/task state machine transitions, and dispatch WAL / aftersale auto-cancel / auto-reship invariants.",
  ];
  if (touchesWeaverUi) {
    focusLines.push(
      "3. Weaver UX & copy: check elderly-friendly & low-literacy copy rules (plain speech, no internal jargon or risk-control terms, single primary CTA).",
    );
  }
  if (touchesAdminOrRouter) {
    focusLines.push(
      `${focusLines.length + 1}. Verification map drift: admin selectors/tabs or cloud router routes changed; flag as warning if verify-wxtz feature docs may need an update.`,
    );
  }

  return [
    "You are performing a strict READ-ONLY single-turn code review for the wuxiantianzhen repository.",
    "RULES:",
    "- Do NOT call any tools, do NOT read extra files, do NOT modify any files, and do NOT run any commands.",
    "- Base your review strictly on the CHANGED FILES and GIT DIFF provided below, and return ONLY JSON conforming to the provided JSON Schema in a single turn.",
    "- Do NOT report formatting, lint, style, or TypeScript compile nits (those are already enforced by `npm run verify`).",
    "- Use `blocker` ONLY for real bugs, security/auth bypasses, secret leaks, data loss/corruption, broken state-machine/ledger/dispatch-reship invariants, or hard business redlines.",
    "- Use `warning` for non-blocking edge cases, missing tests, or docs/skill drift.",
    "",
    "REPO BLIND SPOTS TO FOCUS ON:",
    ...focusLines,
    "",
    `SCOPE: ${diffContext.scopeLabel}`,
    `DIFF SIZE: ${diffContext.totalBytes} bytes${diffContext.truncated ? " (TRUNCATED)" : ""}`,
    "",
    "CHANGED FILES:",
    diffContext.filesSummary || "(none)",
    "",
    "GIT DIFF:",
    "```diff",
    diffContext.diffText,
    "```",
  ].join("\n");
}

function makeRunnerError(reason, stderr) {
  return {
    kind: "runner_error",
    ok: false,
    exitCode: 2,
    reason,
    stderr: String(stderr ?? ""),
  };
}

function validateFinding(item, index) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { ok: false, error: `findings[${index}] must be an object` };
  }
  if (!VALID_SEVERITIES.has(item.severity)) {
    return { ok: false, error: `findings[${index}].severity invalid: ${String(item.severity)}` };
  }
  if (typeof item.file !== "string" || item.file.length === 0) {
    return { ok: false, error: `findings[${index}].file must be a non-empty string` };
  }
  if (!VALID_CATEGORIES.has(item.category)) {
    return { ok: false, error: `findings[${index}].category invalid: ${String(item.category)}` };
  }
  for (const field of ["title", "detail", "suggestion"]) {
    if (typeof item[field] !== "string") {
      return { ok: false, error: `findings[${index}].${field} must be a string` };
    }
  }
  if (item.line !== undefined && (!Number.isInteger(item.line) || item.line < 1)) {
    return { ok: false, error: `findings[${index}].line must be a positive integer when present` };
  }

  const normalized = {
    severity: item.severity,
    file: item.file,
    category: item.category,
    title: item.title,
    detail: item.detail,
    suggestion: item.suggestion,
  };
  if (item.line !== undefined) {
    normalized.line = item.line;
  }
  return { ok: true, finding: normalized };
}

export function evaluateAiReviewOutput(raw) {
  const exitCode = Number(raw?.exitCode ?? 1);
  const stdout = String(raw?.stdout ?? "");
  const stderr = String(raw?.stderr ?? "");

  if (exitCode !== 0) {
    return makeRunnerError(`agy exited with non-zero status ${exitCode}`, stderr);
  }

  const trimmed = stdout.trim();
  if (!trimmed) {
    return makeRunnerError("agy produced empty stdout", stderr);
  }

  let envelope;
  try {
    envelope = JSON.parse(trimmed);
  } catch (err) {
    return makeRunnerError(`Failed to parse agy JSON envelope: ${String(err)}`, stderr);
  }

  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    return makeRunnerError("agy JSON envelope must be an object", stderr);
  }
  if (envelope.status !== "SUCCESS") {
    return makeRunnerError(`agy envelope status was not SUCCESS (got ${String(envelope.status)})`, stderr);
  }

  let payload = envelope.structured_output;
  if (payload === undefined || payload === null) {
    if (typeof envelope.response === "string" && envelope.response.trim().length > 0) {
      try {
        payload = JSON.parse(envelope.response.trim());
      } catch (err) {
        return makeRunnerError(`Missing structured_output and failed to parse response JSON: ${String(err)}`, stderr);
      }
    } else {
      return makeRunnerError("Missing structured_output in agy envelope", stderr);
    }
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return makeRunnerError("structured_output must be an object", stderr);
  }
  if (typeof payload.summary !== "string") {
    return makeRunnerError("structured_output.summary must be a string", stderr);
  }
  if (!Array.isArray(payload.findings)) {
    return makeRunnerError("structured_output.findings must be an array", stderr);
  }

  const findings = [];
  for (let i = 0; i < payload.findings.length; i += 1) {
    const check = validateFinding(payload.findings[i], i);
    if (!check.ok) {
      return makeRunnerError(`Invalid structured_output schema: ${check.error}`, stderr);
    }
    findings.push(check.finding);
  }

  const blockers = findings.filter((f) => f.severity === "blocker");
  const warnings = findings.filter((f) => f.severity === "warning");
  const status = blockers.length > 0 ? "block" : warnings.length > 0 ? "warn" : "pass";
  const ok = blockers.length === 0;
  const verdictExitCode = blockers.length > 0 ? 1 : 0;

  return {
    kind: "reviewed",
    ok,
    exitCode: verdictExitCode,
    status,
    summary: payload.summary,
    findings,
    blockers,
    warnings,
    meta: {
      durationSeconds:
        typeof envelope.duration_seconds === "number" && Number.isFinite(envelope.duration_seconds)
          ? envelope.duration_seconds
          : null,
      usage: envelope.usage ?? null,
    },
  };
}

export function getAiReviewReceiptPath(rootDir = process.cwd()) {
  return path.join(rootDir, AI_REVIEW_RECEIPT_REL_PATH);
}

export function computeAiReviewReceiptDigest(receipt) {
  const canonical = JSON.stringify({
    schemaVersion: receipt.schemaVersion,
    commit: receipt.commit,
    reviewedTreeHash: receipt.reviewedTreeHash,
    worktreeFingerprint: receipt.worktreeFingerprint,
    baseRef: receipt.baseRef ?? null,
    status: receipt.status,
    blockerCount: Number(receipt.blockerCount ?? 0),
    warningCount: Number(receipt.warningCount ?? 0),
    finishedAt: receipt.finishedAt,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function isConsistentVerdictCounts(status, blockerCount, warningCount) {
  if (status === "pass") return blockerCount === 0 && warningCount === 0;
  if (status === "warn") return blockerCount === 0 && warningCount > 0;
  if (status === "block") return blockerCount > 0;
  return false;
}

export function writeAiReviewReceipt(rootDir, verdict, opts = {}) {
  const state = opts.worktreeState ?? computeWorktreeState(rootDir);
  if (!state.ok) {
    throw new Error(`Cannot write AI review receipt: ${state.error}`);
  }
  const status = verdict?.status;
  if (!VALID_REVIEW_STATUSES.has(status)) {
    throw new Error(`Invalid AI review verdict status: ${String(status)}`);
  }

  const blockerCount = Array.isArray(verdict?.blockers)
    ? verdict.blockers.length
    : Number.isInteger(verdict?.blockerCount) && verdict.blockerCount >= 0
      ? verdict.blockerCount
      : 0;
  const warningCount = Array.isArray(verdict?.warnings)
    ? verdict.warnings.length
    : Number.isInteger(verdict?.warningCount) && verdict.warningCount >= 0
      ? verdict.warningCount
      : 0;

  if (!isConsistentVerdictCounts(status, blockerCount, warningCount)) {
    throw new Error(
      `Inconsistent AI review receipt counts for status=${status}: blockerCount=${blockerCount}, warningCount=${warningCount}`,
    );
  }

  const reviewedTreeHash = state.worktreeTreeHash ?? state.worktreeFingerprint;
  const receipt = {
    schemaVersion: AI_REVIEW_RECEIPT_SCHEMA_VERSION,
    commit: state.commit,
    reviewedTreeHash,
    worktreeFingerprint: reviewedTreeHash,
    baseRef: opts.baseRef ?? null,
    status,
    blockerCount,
    warningCount,
    finishedAt: new Date().toISOString(),
    digest: "",
  };
  receipt.digest = computeAiReviewReceiptDigest(receipt);

  const absPath = getAiReviewReceiptPath(rootDir);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, absPath);
  return receipt;
}

export function evaluateAiReviewReceipt(rootDir, currentState = null) {
  const absPath = getAiReviewReceiptPath(rootDir);
  if (!fs.existsSync(absPath)) {
    return { status: "missing" };
  }

  const state = currentState ?? computeWorktreeState(rootDir);
  if (!state || !state.ok) {
    return { status: "stale" };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(absPath, "utf8"));
  } catch {
    return { status: "stale" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "stale" };
  }
  if (parsed.schemaVersion !== AI_REVIEW_RECEIPT_SCHEMA_VERSION) {
    return { status: "stale" };
  }
  if (typeof parsed.reviewedTreeHash !== "string" || !/^[0-9a-f]{40,64}$/.test(parsed.reviewedTreeHash)) {
    return { status: "stale" };
  }
  const expectedDigest = computeAiReviewReceiptDigest(parsed);
  if (typeof parsed.digest !== "string" || parsed.digest !== expectedDigest) {
    return { status: "stale" };
  }
  const currentTreeHash = state.worktreeTreeHash ?? state.worktreeFingerprint;
  if (parsed.reviewedTreeHash !== currentTreeHash) {
    return { status: "stale" };
  }
  if (!VALID_REVIEW_STATUSES.has(parsed.status)) {
    return { status: "stale" };
  }
  if (!Number.isInteger(parsed.blockerCount) || parsed.blockerCount < 0) {
    return { status: "stale" };
  }
  if (!Number.isInteger(parsed.warningCount) || parsed.warningCount < 0) {
    return { status: "stale" };
  }
  if (!isConsistentVerdictCounts(parsed.status, parsed.blockerCount, parsed.warningCount)) {
    return { status: "stale" };
  }
  const finishedMs = Date.parse(String(parsed.finishedAt ?? ""));
  if (!Number.isFinite(finishedMs) || finishedMs > Date.now() + 5 * 60 * 1000) {
    return { status: "stale" };
  }

  return {
    status: parsed.status,
    receipt: parsed,
  };
}

function formatHumanReport(verdict, diffContext) {
  if (verdict.kind === "runner_error") {
    const lines = [`[review:ai] ERROR — ${verdict.reason}`];
    if (verdict.stderr.trim()) {
      lines.push(`stderr: ${verdict.stderr.trim()}`);
    }
    return lines.join("\n");
  }

  const header = `[review:ai] ${verdict.status.toUpperCase()} — ${verdict.blockers.length} blocker(s), ${verdict.warnings.length} warning(s) (${diffContext.scopeLabel})`;
  const lines = [header, `Summary: ${verdict.summary}`];
  for (const f of verdict.findings) {
    const loc = f.line ? `${f.file}:${f.line}` : f.file;
    lines.push(`- [${f.severity.toUpperCase()}][${f.category}] ${loc} — ${f.title}`);
    lines.push(`  Detail: ${f.detail}`);
    lines.push(`  Suggestion: ${f.suggestion}`);
  }
  return lines.join("\n");
}

function printHelp() {
  console.log(`Usage: node scripts/ai-review.mjs [options]

Options:
  --cached, --staged         Review staged diff (git diff --cached)
  --base <ref>               Review <ref>...HEAD (plus working tree diff if dirty)
  --model <name>             Override model (or AI_REVIEW_MODEL env var)
  --effort <level>           Set reasoning effort level (default: ${DEFAULT_EFFORT}, or AI_REVIEW_EFFORT)
  --timeout <dur>            Set agy --print-timeout (default: ${DEFAULT_TIMEOUT})
  --max-diff-bytes <n>       Max diff bytes inlined in prompt (default: ${DEFAULT_MAX_DIFF_BYTES})
  --json                     Print structured result JSON to stdout
  --agy-bin <path>           Override agy binary (or AI_REVIEW_AGY_BIN env var)
  -h, --help                 Show this help message
`);
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[review:ai] ${String(err)}`);
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const rootDir = resolveGitToplevel(process.cwd()) ?? process.cwd();
  const preState = !opts.cached ? computeWorktreeState(rootDir) : null;

  let diffContext;
  try {
    diffContext = collectDiffContext(rootDir, {
      cached: opts.cached,
      base: opts.base,
      maxDiffBytes: opts.maxDiffBytes,
    });
  } catch (err) {
    const errRes = makeRunnerError(`Failed to collect git diff: ${String(err)}`, "");
    if (opts.json) {
      console.log(JSON.stringify(errRes, null, 2));
    } else {
      console.error(`[review:ai] ERROR — ${errRes.reason}`);
    }
    process.exit(2);
  }

  if (!diffContext.hasChanges) {
    if (opts.json) {
      console.log(JSON.stringify({ status: "skipped", summary: "No changes to review", findings: [] }, null, 2));
    } else {
      console.log(`[review:ai] SKIPPED — No changes to review (${diffContext.scopeLabel}).`);
    }
    process.exit(0);
  }

  const absSchemaPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "ai-review-schema.json");
  const prompt = buildReviewPrompt(diffContext);
  const agyArgs = [
    "--sandbox",
    "--disable-slash-commands",
    "--output-format",
    "json",
    "--json-schema",
    absSchemaPath,
    "--print-timeout",
    opts.timeout,
  ];
  if (opts.model) agyArgs.push("--model", opts.model);
  if (opts.effort) agyArgs.push("--effort", opts.effort);
  agyArgs.push("-p", prompt);

  const proc = spawnSync(opts.agyBin, agyArgs, {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const verdict = proc.error
    ? makeRunnerError(`Failed to spawn ${opts.agyBin}: ${proc.error.message}`, "")
    : evaluateAiReviewOutput({
        exitCode: proc.status ?? 1,
        stdout: proc.stdout ?? "",
        stderr: proc.stderr ?? "",
      });

  let receiptSkippedReason = null;
  if (!opts.cached && verdict.kind === "reviewed") {
    try {
      const postState = computeWorktreeState(rootDir);
      if (
        preState?.ok &&
        postState.ok &&
        postState.commit === preState.commit &&
        postState.worktreeTreeHash === preState.worktreeTreeHash
      ) {
        writeAiReviewReceipt(rootDir, verdict, { worktreeState: postState, baseRef: opts.base });
      } else {
        receiptSkippedReason = "审查期间检测到提交或工作区内容发生变化，拒绝写入回执，请保持文件稳定后重跑 npm run review:ai。";
      }
    } catch {
      // Receipt persistence is best-effort and must not change review:ai exit code.
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(verdict, null, 2));
  } else {
    const text = formatHumanReport(verdict, diffContext);
    if (verdict.exitCode === 0) {
      console.log(text);
    } else {
      console.error(text);
    }
    if (receiptSkippedReason) {
      console.error(`[review:ai] WARN — ${receiptSkippedReason}`);
    }
  }

  process.exit(verdict.exitCode);
}

if (isMainModule(import.meta.url)) {
  main();
}

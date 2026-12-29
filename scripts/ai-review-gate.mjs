#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import { hasGitHead, runGit } from "./ai-review-receipt.mjs";
import { isMainModule, resolveCommitSha, resolveGitToplevel } from "./verify-receipt.mjs";

export const VALID_SCOPES = new Set(["introduced", "preexisting"]);
export const VALID_SEVERITIES = new Set(["blocker", "warning"]);
export const VALID_CATEGORIES = new Set(["security", "correctness", "data-integrity", "ux-copy", "test-or-docs", "other"]);
export const FINDING_ID_RE = /^F-[0-9a-f]{8}$/;

export const EXCLUDED_REVIEW_LOCKFILES = Object.freeze([
  "pnpm-lock.yaml",
  "package-lock.json",
]);
export const EXCLUDED_REVIEW_LOCKFILE_SET = new Set(EXCLUDED_REVIEW_LOCKFILES);

export const EXCLUDED_SYNCED_GENERATED_FILES = Object.freeze([
  "packages/admin/src/sharedDoudianRules.js",
  "packages/admin/src/sharedDoudianRules.d.ts",
  "packages/admin/src/sharedDoudianCsvParse.js",
  "packages/admin/src/sharedDoudianCsvParse.d.ts",
  "packages/workstation/src/ego/sharedRulesSnippet.ts",
  "packages/mp-weaver/utils/sharedPrimitives.ts",
  "packages/mp-buyer/utils/sharedPrimitives.ts",
]);
export const EXCLUDED_SYNCED_GENERATED_FILE_SET = new Set(EXCLUDED_SYNCED_GENERATED_FILES);

export function normalizeRepoPath(raw) {
  let normalized = String(raw ?? "").trim().replace(/\\/g, "/");
  normalized = normalized.replace(/ \(untracked\)$/, "");
  normalized = normalized.replace(/^\.\//, "");
  if (normalized.startsWith("a/") || normalized.startsWith("b/")) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

export function isExcludedReviewFilePath(rawPath) {
  const rel = normalizeRepoPath(rawPath);
  if (!rel) return false;
  if (EXCLUDED_SYNCED_GENERATED_FILE_SET.has(rel)) return true;
  const base = rel.includes("/") ? rel.slice(rel.lastIndexOf("/") + 1) : rel;
  return EXCLUDED_REVIEW_LOCKFILE_SET.has(base);
}

export function computeFindingId(finding, occurrence = 1) {
  const file = normalizeRepoPath(finding?.file ?? "");
  const line = Number.isInteger(finding?.line) && finding.line > 0 ? String(finding.line) : "";
  const scope = String(finding?.scope ?? "").trim().toLowerCase();
  const effectiveSeverity = String(
    finding?.originalSeverity ?? finding?.preArbitrationSeverity ?? finding?.severity ?? "",
  )
    .trim()
    .toLowerCase();
  const category = String(finding?.category ?? "").trim().toLowerCase();
  const title = String(finding?.title ?? "").trim().replace(/\s+/g, " ");
  const canonical = `${scope}|${effectiveSeverity}|${category}|${file}|${line}|${title}`;
  const seed = occurrence > 1 ? `${canonical}#${occurrence}` : canonical;
  return `F-${crypto.createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 8)}`;
}

export function extractChangedFilesFromSummary(filesSummary) {
  const changed = new Set();
  for (const rawLine of String(filesSummary ?? "").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cols = line.split("\t");
    const candidates = cols.length > 1 ? cols.slice(1) : [cols[0]];
    for (const rawPath of candidates) {
      const cleaned = normalizeRepoPath(rawPath);
      if (cleaned) changed.add(cleaned);
    }
  }
  return changed;
}

export function validateGateFinding(item, index) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { ok: false, error: `findings[${index}] must be an object` };
  }
  if (!VALID_SCOPES.has(item.scope)) {
    return { ok: false, error: `findings[${index}].scope invalid: ${String(item.scope)}` };
  }
  if (!VALID_SEVERITIES.has(item.severity)) {
    return { ok: false, error: `findings[${index}].severity invalid: ${String(item.severity)}` };
  }
  if (typeof item.file !== "string" || item.file.trim().length === 0) {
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
    scope: item.scope,
    severity: item.severity,
    file: item.file,
    category: item.category,
    title: item.title,
    detail: item.detail,
    suggestion: item.suggestion,
    ...(item.line !== undefined ? { line: item.line } : {}),
    ...(typeof item.findingId === "string" && FINDING_ID_RE.test(item.findingId) ? { findingId: item.findingId } : {}),
  };
  return { ok: true, finding: normalized };
}

export function applyAiReviewGate(findings, opts = {}) {
  const changedFileSet = opts.changedFiles
    ? new Set([...opts.changedFiles].map((p) => normalizeRepoPath(p)).filter(Boolean))
    : null;
  const gated = [];
  const usedFindingIds = new Set();
  let downgradedCount = 0;
  let outsideDiffFileCount = 0;

  for (const item of findings ?? []) {
    const next = { ...item };
    if (next.severity === "blocker" && next.scope === "preexisting") {
      next.severity = "warning";
      next.originalSeverity = "blocker";
      next.downgradeReason = "preexisting_scope";
    }
    if (next.downgradeReason) {
      downgradedCount += 1;
    }
    if (changedFileSet !== null) {
      const inDiff = changedFileSet.has(normalizeRepoPath(next.file));
      if (!inDiff) {
        next.outsideDiffFile = true;
        outsideDiffFileCount += 1;
      } else {
        delete next.outsideDiffFile;
      }
    }
    if (typeof next.findingId === "string" && FINDING_ID_RE.test(next.findingId) && !usedFindingIds.has(next.findingId)) {
      usedFindingIds.add(next.findingId);
    } else {
      let occurrence = 1;
      let candidate = computeFindingId(next, occurrence);
      while (usedFindingIds.has(candidate)) {
        occurrence += 1;
        candidate = computeFindingId(next, occurrence);
      }
      usedFindingIds.add(candidate);
      next.findingId = candidate;
    }
    gated.push(next);
  }

  const blockers = gated.filter((f) => f.severity === "blocker");
  const warnings = gated.filter((f) => f.severity === "warning");
  const status = blockers.length > 0 ? "block" : warnings.length > 0 ? "warn" : "pass";
  const ok = blockers.length === 0;
  const exitCode = blockers.length > 0 ? 1 : 0;

  return {
    findings: gated,
    blockers,
    warnings,
    downgradedCount,
    outsideDiffFileCount,
    status,
    ok,
    exitCode,
  };
}

function parseGateCliArgs(argv) {
  const opts = { inputPath: null, base: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--base") {
      const val = argv[i + 1];
      if (!val || val.startsWith("-")) {
        throw new Error("Missing or invalid value for --base");
      }
      opts.base = val;
      i += 1;
    } else if (arg.startsWith("--base=")) {
      const val = arg.slice("--base=".length);
      if (!val || val.startsWith("-")) {
        throw new Error("Invalid value for --base");
      }
      opts.base = val;
    } else if (arg === "-" || !arg.startsWith("-")) {
      if (opts.inputPath !== null) {
        throw new Error(`Unexpected extra argument: ${arg}`);
      }
      opts.inputPath = arg;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

function collectChangedFilesForBase(rootDir, baseRef) {
  const resolvedBase = resolveCommitSha(rootDir, baseRef);
  if (!resolvedBase) {
    throw new Error(`Unable to resolve --base commit ref: ${baseRef}`);
  }
  const summaryParts = [];
  const baseStat = runGit(rootDir, ["diff", "--name-status", `${resolvedBase}...HEAD`]).trim();
  if (baseStat) summaryParts.push(baseStat);
  if (hasGitHead(rootDir)) {
    const dirtyStat = runGit(rootDir, ["diff", "--name-status", "HEAD"]).trim();
    if (dirtyStat) summaryParts.push(dirtyStat);
  }
  const untrackedRaw = runGit(rootDir, ["ls-files", "--others", "--exclude-standard", "-z"]);
  for (const relPath of untrackedRaw.split("\0")) {
    if (relPath) summaryParts.push(`A\t${relPath}`);
  }
  return extractChangedFilesFromSummary(summaryParts.join("\n"));
}

function formatHumanGateReport(result) {
  const header = `[review:gate] ${result.status.toUpperCase()} — ${result.blockers.length} blocker(s), ${result.warnings.length} warning(s), downgraded=${result.downgradedCount}, outsideDiff=${result.outsideDiffFileCount}`;
  const lines = [header];
  for (const f of result.findings) {
    const loc = f.line ? `${f.file}:${f.line}` : f.file;
    const sevLabel = f.downgradeReason
      ? `WARNING (downgraded from BLOCKER: ${f.downgradeReason})`
      : f.severity.toUpperCase();
    const outsideTag = f.outsideDiffFile ? " [outside-diff-file]" : "";
    lines.push(`- [${sevLabel}][${f.scope}][${f.category}] ${loc}${outsideTag} — ${f.title}`);
  }
  return lines.join("\n");
}

function printGateHelp() {
  console.log(`Usage: node scripts/ai-review-gate.mjs <input.json | -> [options]

Options:
  --base <ref>   Tag findings whose file is outside <ref>...HEAD + working tree
  --json         Print gated JSON result to stdout
  -h, --help     Show this help message
`);
}

function main() {
  let opts;
  try {
    opts = parseGateCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[review:gate] ERROR — ${String(err)}`);
    process.exit(2);
  }

  if (opts.help) {
    printGateHelp();
    process.exit(0);
  }

  const inputTarget = opts.inputPath ?? "-";
  let rawText;
  try {
    rawText = inputTarget === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(inputTarget, "utf8");
  } catch (err) {
    console.error(`[review:gate] ERROR — Failed to read input: ${String(err)}`);
    process.exit(2);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    console.error(`[review:gate] ERROR — Invalid JSON input: ${String(err)}`);
    process.exit(2);
  }

  const rawFindings = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray(parsed.findings)
      ? parsed.findings
      : null;
  if (rawFindings === null) {
    console.error("[review:gate] ERROR — Input JSON must be an array or an object with a findings array");
    process.exit(2);
  }

  const validated = [];
  for (let i = 0; i < rawFindings.length; i += 1) {
    const check = validateGateFinding(rawFindings[i], i);
    if (!check.ok) {
      console.error(`[review:gate] ERROR — ${check.error}`);
      process.exit(2);
    }
    validated.push(check.finding);
  }

  let changedFiles = null;
  if (opts.base !== null) {
    const rootDir = resolveGitToplevel(process.cwd()) ?? process.cwd();
    try {
      changedFiles = collectChangedFilesForBase(rootDir, opts.base);
    } catch (err) {
      console.error(`[review:gate] ERROR — ${String(err)}`);
      process.exit(2);
    }
  }

  const result = applyAiReviewGate(validated, { changedFiles });
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const out = formatHumanGateReport(result);
    if (result.exitCode === 0) console.log(out);
    else console.error(out);
  }
  process.exit(result.exitCode);
}

if (isMainModule(import.meta.url)) {
  main();
}

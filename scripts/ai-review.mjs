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
export const AI_REVIEW_RECEIPT_SCHEMA_VERSION = 3;

export const DEFAULT_TIMEOUT = "180s";
export const DEFAULT_EFFORT = "medium";
export const DEFAULT_MAX_DIFF_BYTES = 60000;

const VENDOR_ALIASES = new Map([
  ["anthropic", "anthropic"],
  ["claude", "anthropic"],
  ["google", "google"],
  ["gemini", "google"],
  ["openai", "openai"],
  ["gpt", "openai"],
  ["codex", "openai"],
]);
const CROSS_VENDOR_PRIORITY = Object.freeze(["anthropic", "google", "openai"]);
const HIGH_RISK_PATH_RE =
  /(?:^|[\t\n])(?:packages\/cloud\/src\/services\/|packages\/workstation\/src\/(?:drivers|ego)\/|formal\/|scripts\/(?:formal|audit)\/|\.github\/workflows\/)/m;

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

export function normalizeVendorName(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  return VENDOR_ALIASES.get(cleaned) ?? cleaned;
}

export function inferVendorFromModel(model) {
  if (typeof model !== "string") return null;
  const m = model.trim().toLowerCase();
  if (!m || m === "default") return null;
  if (m.includes("claude") || m.includes("anthropic")) return "anthropic";
  if (m.includes("gemini") || m.includes("google")) return "google";
  if (m.startsWith("gpt-") || /^o[134](?:-|$)/.test(m) || m.includes("codex") || m.includes("openai")) {
    return "openai";
  }
  return null;
}

export function resolveReviewerRouting(opts = {}) {
  const authorVendor = normalizeVendorName(opts.authorVendor ?? process.env.WXTZ_AUTHOR_VENDOR ?? null);
  const explicitReviewerVendor = normalizeVendorName(opts.reviewerVendor ?? process.env.WXTZ_REVIEWER_VENDOR ?? null);
  const rawModel =
    opts.reviewerModel ??
    opts.model ??
    process.env.WXTZ_REVIEWER_MODEL ??
    process.env.AI_REVIEW_MODEL ??
    null;
  const modelArg = typeof rawModel === "string" && rawModel.trim().length > 0 ? rawModel.trim() : null;
  const inferredVendor = inferVendorFromModel(modelArg);

  let reviewerVendor = explicitReviewerVendor ?? inferredVendor;
  if (!reviewerVendor && authorVendor) {
    reviewerVendor = CROSS_VENDOR_PRIORITY.find((v) => v !== authorVendor) ?? "cross-default";
  }
  if (!reviewerVendor) {
    reviewerVendor = "auto";
  }

  const reviewerModel = modelArg ?? "default";
  const crossVendor = Boolean(
    authorVendor && reviewerVendor && reviewerVendor !== "auto" && authorVendor !== reviewerVendor,
  );
  const effort =
    typeof opts.effort === "string" && opts.effort.trim().length > 0
      ? opts.effort.trim()
      : process.env.AI_REVIEW_EFFORT?.trim() || DEFAULT_EFFORT;

  return {
    authorVendor,
    reviewerVendor,
    reviewerModel,
    modelArg,
    effort,
    crossVendor,
  };
}

const VALUE_FLAG_HANDLERS = new Map([
  ["--base", (opts, value) => { opts.base = value; }],
  ["--model", (opts, value) => { opts.model = value; opts.reviewerModel = value; }],
  ["--reviewer-model", (opts, value) => { opts.model = value; opts.reviewerModel = value; }],
  ["--author-vendor", (opts, value) => { opts.authorVendor = value; }],
  ["--reviewer-vendor", (opts, value) => { opts.reviewerVendor = value; }],
  ["--effort", (opts, value) => { opts.effort = value; }],
  ["--timeout", (opts, value) => { opts.timeout = value; }],
  ["--agy-bin", (opts, value) => { opts.agyBin = value; }],
  [
    "--max-diff-bytes",
    (opts, rawNum) => {
      const parsed = Number(rawNum);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --max-diff-bytes value: ${rawNum}`);
      }
      opts.maxDiffBytes = parsed;
    },
  ],
]);

export function parseCliArgs(argv) {
  const explicitModel = process.env.WXTZ_REVIEWER_MODEL || process.env.AI_REVIEW_MODEL || null;
  const opts = {
    cached: false,
    base: null,
    model: explicitModel,
    reviewerModel: explicitModel,
    authorVendor: process.env.WXTZ_AUTHOR_VENDOR || null,
    reviewerVendor: process.env.WXTZ_REVIEWER_VENDOR || null,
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
    } else if (VALUE_FLAG_HANDLERS.has(arg)) {
      VALUE_FLAG_HANDLERS.get(arg)(opts, readFlagValue(argv, i, arg));
      i += 1;
    } else {
      const eqIdx = arg.indexOf("=");
      const flag = eqIdx > 0 ? arg.slice(0, eqIdx) : "";
      if (VALUE_FLAG_HANDLERS.has(flag)) {
        VALUE_FLAG_HANDLERS.get(flag)(opts, readInlineFlagValue(arg, `${flag}=`, flag));
      } else {
        throw new Error(`Unknown CLI argument: ${arg}`);
      }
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

    const text = buf.toString("utf8");
    const prefixed = text
      .split("\n")
      .map((line) => `+${line}`)
      .join("\n");
    diffChunks.push(`diff --git a/${relPath} b/${relPath}\nnew file\n--- /dev/null\n+++ b/${relPath}\n${prefixed}\n`);
  }

  return { summaryLines, diffChunks };
}

function classifyPackageKey(relPath) {
  const normalized = String(relPath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 1) return "root";
  if (parts[0] === "packages" || parts[0] === "scripts" || parts[0] === ".github") {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

function parseFilePathFromDiffHeader(block) {
  const firstLine = block.split("\n", 1)[0] ?? "";
  const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(firstLine);
  if (!match) return "unknown";
  return match[2] === "/dev/null" ? match[1] : match[2];
}

function splitDiffIntoFileEntries(rawDiff, sectionOrder = 0, sectionLabel = null) {
  const text = String(rawDiff ?? "").trim();
  if (!text) return [];
  const starts = [];
  let cursor = 0;
  while (cursor < text.length) {
    if (text.startsWith("diff --git ", cursor) && (cursor === 0 || text[cursor - 1] === "\n")) {
      starts.push(cursor);
    }
    const nl = text.indexOf("\n", cursor);
    if (nl < 0) break;
    cursor = nl + 1;
  }
  if (starts.length === 0) {
    return [
      {
        filePath: "unknown",
        packageKey: "root",
        sectionOrder,
        sectionLabel,
        text,
        bytes: Buffer.byteLength(text, "utf8"),
      },
    ];
  }
  const entries = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i];
    const end = i + 1 < starts.length ? starts[i + 1] : text.length;
    const block = text.slice(start, end).replace(/\n+$/, "");
    if (!block) continue;
    const filePath = parseFilePathFromDiffHeader(block);
    entries.push({
      filePath,
      packageKey: classifyPackageKey(filePath),
      sectionOrder,
      sectionLabel,
      text: block,
      bytes: Buffer.byteLength(block, "utf8"),
    });
  }
  return entries;
}

function splitOversizedTextUtf8(text, maxBytes) {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return [text];
  const minSliceBudget = Math.max(4, maxBytes);
  const parts = [];
  const lines = text.split("\n");
  let current = "";
  let currentBytes = 0;

  const flush = () => {
    if (current.length > 0) {
      parts.push(current);
      current = "";
      currentBytes = 0;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = i < lines.length - 1 ? `${lines[i]}\n` : lines[i];
    if (line.length === 0) continue;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (lineBytes <= minSliceBudget) {
      if (currentBytes > 0 && currentBytes + lineBytes > minSliceBudget) {
        flush();
      }
      current += line;
      currentBytes += lineBytes;
      continue;
    }
    flush();
    const lineBuf = Buffer.from(line, "utf8");
    let offset = 0;
    while (offset < lineBuf.length) {
      const piece = sliceUtf8Safe(lineBuf.subarray(offset), minSliceBudget);
      const pieceBytes = Buffer.byteLength(piece, "utf8");
      if (pieceBytes === 0) break;
      parts.push(piece);
      offset += pieceBytes;
    }
  }
  flush();
  return parts;
}

function splitFileEntryIntoParts(entry, maxDiffBytes) {
  if (entry.bytes <= maxDiffBytes) {
    return [{ ...entry, partIndex: 1, partCount: 1, coveredBytes: entry.bytes }];
  }
  const hunkIdx = entry.text.indexOf("\n@@ ");
  const header = hunkIdx >= 0 ? entry.text.slice(0, hunkIdx + 1) : `${entry.text.split("\n", 1)[0] ?? ""}\n`;
  const body = hunkIdx >= 0 ? entry.text.slice(hunkIdx + 1) : entry.text.slice(Math.max(0, header.length));
  const headerBytes = Buffer.byteLength(header, "utf8");
  const canRepeatHeader = headerBytes < Math.floor(maxDiffBytes * 0.5) && body.length > 0;
  const payloadBudget = canRepeatHeader ? Math.max(4, maxDiffBytes - headerBytes) : Math.max(4, maxDiffBytes);
  const rawParts = canRepeatHeader
    ? splitOversizedTextUtf8(body, payloadBudget)
    : splitOversizedTextUtf8(entry.text, payloadBudget);
  const totalParts = rawParts.length;
  return rawParts.map((part, idx) => {
    const partText = canRepeatHeader ? `${header}${part}` : part;
    return {
      filePath: entry.filePath,
      packageKey: entry.packageKey,
      sectionOrder: entry.sectionOrder,
      sectionLabel: entry.sectionLabel,
      text: partText,
      bytes: Buffer.byteLength(partText, "utf8"),
      coveredBytes: canRepeatHeader
        ? (idx === 0 ? headerBytes : 0) + Buffer.byteLength(part, "utf8")
        : Buffer.byteLength(part, "utf8"),
      partIndex: idx + 1,
      partCount: totalParts,
    };
  });
}

function parseSummaryLinesByFile(filesSummary) {
  const byFile = new Map();
  for (const rawLine of String(filesSummary ?? "").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cols = line.split("\t");
    if (cols.length < 2) continue;
    const rawPath = cols[cols.length - 1].replace(/ \(untracked\)$/, "");
    const existing = byFile.get(rawPath) ?? [];
    existing.push(line);
    byFile.set(rawPath, existing);
  }
  return byFile;
}

export function chunkDiffEntries(entries, filesSummary, maxDiffBytes = DEFAULT_MAX_DIFF_BYTES) {
  if (entries.length === 0) {
    return { chunks: [], totalBytes: 0, coveredBytes: 0, truncatedBytes: 0 };
  }
  const summaryByFile = parseSummaryLinesByFile(filesSummary);
  const sortedEntries = [...entries].sort((a, b) => {
    const pkgCmp = a.packageKey.localeCompare(b.packageKey);
    if (pkgCmp !== 0) return pkgCmp;
    if (a.sectionOrder !== b.sectionOrder) return a.sectionOrder - b.sectionOrder;
    return a.filePath.localeCompare(b.filePath);
  });

  const pkgBuckets = new Map();
  let totalBytes = 0;
  for (const entry of sortedEntries) {
    totalBytes += entry.bytes;
    const list = pkgBuckets.get(entry.packageKey) ?? [];
    list.push(entry);
    pkgBuckets.set(entry.packageKey, list);
  }

  const rawChunks = [];
  let active = null;
  const pushActive = () => {
    if (active && active.parts.length > 0) {
      rawChunks.push(active);
    }
    active = null;
  };
  const makeChunk = (packageKey) => ({
    packageKeys: new Set([packageKey]),
    parts: [],
    bytes: 0,
  });

  for (const [packageKey, pkgEntries] of pkgBuckets.entries()) {
    const pkgTotalBytes = pkgEntries.reduce((sum, e) => sum + e.bytes + 1, 0);
    if (active && active.bytes + pkgTotalBytes <= maxDiffBytes) {
      active.packageKeys.add(packageKey);
    } else if (pkgTotalBytes <= maxDiffBytes) {
      pushActive();
      active = makeChunk(packageKey);
    } else {
      pushActive();
    }

    for (const entry of pkgEntries) {
      const entryParts = splitFileEntryIntoParts(entry, maxDiffBytes);
      for (const part of entryParts) {
        const sepBytes = active && active.parts.length > 0 ? 1 : 0;
        if (active && active.parts.length > 0 && active.bytes + sepBytes + part.bytes > maxDiffBytes) {
          pushActive();
        }
        if (!active) active = makeChunk(packageKey);
        active.packageKeys.add(packageKey);
        active.parts.push(part);
        active.bytes += (active.parts.length > 1 ? 1 : 0) + part.bytes;
      }
    }
  }
  pushActive();

  let coveredBytes = 0;
  const totalChunks = rawChunks.length;
  const chunks = rawChunks.map((chunk, idx) => {
    const files = [...new Set(chunk.parts.map((p) => p.filePath))].sort();
    const pkgKeys = [...chunk.packageKeys].sort();
    const summaryLines = [];
    for (const f of files) {
      const matched = summaryByFile.get(f);
      if (matched && matched.length > 0) {
        summaryLines.push(...matched);
      } else {
        summaryLines.push(`M\t${f}`);
      }
    }
    const diffText = chunk.parts
      .map((p) => (p.sectionLabel && p.partIndex === 1 ? `# ${p.sectionLabel}\n${p.text}` : p.text))
      .join("\n");
    for (const p of chunk.parts) coveredBytes += p.coveredBytes;
    const partMeta = chunk.parts.length === 1 ? chunk.parts[0] : null;
    return {
      index: idx + 1,
      total: totalChunks,
      packageKey: pkgKeys.join("+"),
      files,
      filesSummary: [...new Set(summaryLines)].join("\n"),
      diffText,
      bytes: Buffer.byteLength(diffText, "utf8"),
      partIndex: partMeta ? partMeta.partIndex : 1,
      partCount: partMeta ? partMeta.partCount : 1,
    };
  });

  const truncatedBytes = Math.max(0, totalBytes - coveredBytes);
  return { chunks, totalBytes, coveredBytes, truncatedBytes };
}

export function collectDiffContext(rootDir, opts = {}) {
  const maxDiffBytes = opts.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const summaryParts = [];
  const diffEntries = [];
  let scopeLabel = "working-tree (HEAD + untracked)";

  if (opts.cached && opts.base !== undefined && opts.base !== null) {
    throw new Error("Cannot combine cached mode with base ref");
  }

  if (opts.cached) {
    scopeLabel = "staged (--cached)";
    const stat = runGit(rootDir, ["diff", "--cached", "--name-status"]).trim();
    const diff = runGit(rootDir, ["diff", "--cached", "--no-color"]);
    if (stat) summaryParts.push(stat);
    if (diff.trim()) diffEntries.push(...splitDiffIntoFileEntries(diff, 0, null));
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
    if (baseDiff.trim()) diffEntries.push(...splitDiffIntoFileEntries(baseDiff, 0, null));

    const dirtyStat = hasGitHead(rootDir) ? runGit(rootDir, ["diff", "--name-status", "HEAD"]).trim() : "";
    const dirtyDiff = hasGitHead(rootDir) ? runGit(rootDir, ["diff", "--no-color", "HEAD"]) : "";
    const untracked = collectUntrackedContext(rootDir);
    if (dirtyStat || untracked.summaryLines.length > 0) {
      scopeLabel = `base (${baseRef}...HEAD + dirty working tree)`;
      const wtLines = [dirtyStat, ...untracked.summaryLines].filter(Boolean).join("\n");
      if (wtLines) summaryParts.push(`# Uncommitted working tree changes\n${wtLines}`);
      const wtDiff = [dirtyDiff.trim(), ...untracked.diffChunks].filter(Boolean).join("\n");
      if (wtDiff) diffEntries.push(...splitDiffIntoFileEntries(wtDiff, 1, "Uncommitted working tree diff"));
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
    if (trackedDiff.trim()) diffEntries.push(...splitDiffIntoFileEntries(trackedDiff, 0, null));
    if (untracked.diffChunks.length > 0) {
      diffEntries.push(...splitDiffIntoFileEntries(untracked.diffChunks.join("\n"), 0, null));
    }
  }

  const filesSummary = summaryParts.join("\n").trim();
  const hasChanges = filesSummary.length > 0 || diffEntries.length > 0;
  const { chunks, totalBytes, truncatedBytes } = chunkDiffEntries(diffEntries, filesSummary, maxDiffBytes);
  const diffText = chunks.length > 0 ? chunks[0].diffText : "";

  return {
    hasChanges,
    scopeLabel,
    filesSummary,
    diffText,
    truncated: truncatedBytes > 0,
    truncatedBytes,
    totalBytes,
    chunkCount: chunks.length,
    chunks,
  };
}

export function isHighRiskFilesSummary(filesSummary) {
  return HIGH_RISK_PATH_RE.test(String(filesSummary ?? ""));
}

export function buildReviewPrompt(diffContext, chunk = null) {
  const activeSummary = chunk ? chunk.filesSummary : diffContext.filesSummary;
  const activeDiffText = chunk ? chunk.diffText : diffContext.diffText;
  const activeBytes = chunk ? chunk.bytes : diffContext.totalBytes;
  const touchesWeaverUi =
    /(?:^|\n)[A-Z][0-9]*\t(?:[^\t\n]*\t)?(?:packages\/mp-(?:weaver|buyer)\/|design\/)/m.test(activeSummary);
  const touchesAdminOrRouter =
    /(?:^|\n)[A-Z][0-9]*\t(?:[^\t\n]*\t)?(?:packages\/admin\/|packages\/cloud\/src\/runtime\/router\.ts)/m.test(
      activeSummary,
    );
  const touchesHighRisk = isHighRiskFilesSummary(activeSummary);

  const focusLines = [
    "1. Security & auth: role checks, webhook signature/replay verification, accidental secrets or credentials.",
    "2. Core invariants: double-entry ledger balance, order/task state machine transitions, and dispatch WAL / aftersale auto-cancel / auto-reship invariants.",
  ];
  if (touchesWeaverUi) {
    focusLines.push(
      `${focusLines.length + 1}. Weaver UX & copy: check elderly-friendly & low-literacy copy rules (plain speech, no internal jargon or risk-control terms, single primary CTA).`,
    );
  }
  if (touchesAdminOrRouter) {
    focusLines.push(
      `${focusLines.length + 1}. Verification map drift: admin selectors/tabs or cloud router routes changed; flag as warning if verify-wxtz feature docs may need an update.`,
    );
  }
  if (touchesHighRisk) {
    focusLines.push(
      `${focusLines.length + 1}. High-risk path evidence: this diff touches high-risk paths (services, drivers, ego, formal, scripts/audit, or workflows). Demand concrete executable repro commands, exact failing inputs/assertions, or line-level proof instead of prose-only opinions.`,
    );
  }

  const chunkMetaLines = chunk
    ? [`CHUNK: ${chunk.index}/${chunk.total} (package: ${chunk.packageKey}, bytes: ${chunk.bytes})`]
    : [];
  if (chunk && chunk.partCount > 1) {
    chunkMetaLines.push(`FILE PART: ${chunk.partIndex}/${chunk.partCount}`);
  }
  const truncatedBytes = Number(diffContext.truncatedBytes ?? 0);
  const highRiskRules = touchesHighRisk
    ? [
        "- For every finding on high-risk paths, `detail` MUST cite concrete executable repro evidence (exact command/input/failing assertion or precise trace) rather than prose-only speculation.",
      ]
    : [];

  return [
    "You are performing a strict READ-ONLY single-turn code review for the wuxiantianzhen repository.",
    "RULES:",
    "- Do NOT call any tools, do NOT read extra files, do NOT modify any files, and do NOT run any commands.",
    "- Base your review strictly on the CHANGED FILES and GIT DIFF provided below, and return ONLY JSON conforming to the provided JSON Schema in a single turn.",
    "- Do NOT report formatting, lint, style, or TypeScript compile nits (those are already enforced by `npm run verify`).",
    "- Use `blocker` ONLY for real bugs, security/auth bypasses, secret leaks, data loss/corruption, broken state-machine/ledger/dispatch-reship invariants, or hard business redlines.",
    "- Use `warning` for non-blocking edge cases, missing tests, or docs/skill drift.",
    ...highRiskRules,
    "",
    "REPO BLIND SPOTS TO FOCUS ON:",
    ...focusLines,
    "",
    `SCOPE: ${diffContext.scopeLabel}`,
    ...chunkMetaLines,
    `DIFF SIZE: ${activeBytes} bytes (total: ${diffContext.totalBytes} bytes, truncatedBytes: ${truncatedBytes})`,
    "",
    "CHANGED FILES:",
    activeSummary || "(none)",
    "",
    "GIT DIFF:",
    "```diff",
    activeDiffText,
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
    severity: item.severity, file: item.file, category: item.category,
    title: item.title, detail: item.detail, suggestion: item.suggestion,
    ...(item.line !== undefined ? { line: item.line } : {}),
  };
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

  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return makeRunnerError("agy JSON envelope must be an object", stderr);
  if (envelope.status !== "SUCCESS") return makeRunnerError(`agy envelope status was not SUCCESS (got ${String(envelope.status)})`, stderr);

  let payload = envelope.structured_output;
  if (payload === undefined || payload === null) {
    if (typeof envelope.response === "string" && envelope.response.trim().length > 0) {
      try { payload = JSON.parse(envelope.response.trim()); } catch (err) {
        return makeRunnerError(`Missing structured_output and failed to parse response JSON: ${String(err)}`, stderr);
      }
    } else {
      return makeRunnerError("Missing structured_output in agy envelope", stderr);
    }
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return makeRunnerError("structured_output must be an object", stderr);
  if (typeof payload.summary !== "string") return makeRunnerError("structured_output.summary must be a string", stderr);
  if (!Array.isArray(payload.findings)) return makeRunnerError("structured_output.findings must be an array", stderr);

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
      model: typeof envelope.model === "string" && envelope.model.trim().length > 0 ? envelope.model.trim() : null,
    },
  };
}

export function runReviewChunks(diffContext, opts = {}) {
  const routing = opts.routing ?? resolveReviewerRouting(opts);
  const chunks =
    Array.isArray(diffContext.chunks) && diffContext.chunks.length > 0
      ? diffContext.chunks
      : [
          {
            index: 1,
            total: 1,
            packageKey: "all",
            files: [],
            filesSummary: diffContext.filesSummary ?? "",
            diffText: diffContext.diffText ?? "",
            bytes: Buffer.byteLength(diffContext.diffText ?? "", "utf8"),
            partIndex: 1,
            partCount: 1,
          },
        ];
  const chunkCount = chunks.length;
  const truncatedBytes = Number(diffContext.truncatedBytes ?? 0);
  const invokeChunk = opts.invokeChunk;

  const seenFindings = new Set();
  const findings = [];
  const summaries = [];
  const chunkUsages = [];
  let totalDurationSeconds = 0;
  let hasDuration = false;
  let detectedModel = null;

  for (const chunk of chunks) {
    const prompt = buildReviewPrompt(diffContext, chunk);
    const chunkVerdict = invokeChunk(prompt, chunk, routing);
    if (!chunkVerdict || chunkVerdict.kind !== "reviewed") {
      return chunkVerdict ?? makeRunnerError(`Chunk ${chunk.index}/${chunk.total} returned invalid verdict`, "");
    }
    if (chunkVerdict.summary) {
      summaries.push(
        chunkCount > 1 ? `[chunk ${chunk.index}/${chunk.total} ${chunk.packageKey}] ${chunkVerdict.summary}` : chunkVerdict.summary,
      );
    }
    for (const f of chunkVerdict.findings ?? []) {
      const key = `${f.severity}|${f.file}|${f.line ?? ""}|${f.category}|${f.title}`;
      if (seenFindings.has(key)) continue;
      seenFindings.add(key);
      findings.push(f);
    }
    if (typeof chunkVerdict.meta?.durationSeconds === "number") {
      totalDurationSeconds += chunkVerdict.meta.durationSeconds;
      hasDuration = true;
    }
    if (chunkVerdict.meta?.usage !== null && chunkVerdict.meta?.usage !== undefined) {
      chunkUsages.push(chunkVerdict.meta.usage);
    }
    if (!detectedModel && typeof chunkVerdict.meta?.model === "string" && chunkVerdict.meta.model.length > 0) {
      detectedModel = chunkVerdict.meta.model;
    }
  }

  const blockers = findings.filter((f) => f.severity === "blocker");
  const warnings = findings.filter((f) => f.severity === "warning");
  const status = blockers.length > 0 ? "block" : warnings.length > 0 ? "warn" : "pass";
  const reviewerModel = routing.modelArg ?? detectedModel ?? routing.reviewerModel;

  return {
    kind: "reviewed",
    ok: blockers.length === 0,
    exitCode: blockers.length > 0 ? 1 : 0,
    status,
    summary: summaries.join(" | "),
    findings,
    blockers,
    warnings,
    meta: {
      durationSeconds: hasDuration ? totalDurationSeconds : null,
      usage: chunkCount === 1 ? (chunkUsages[0] ?? null) : chunkUsages.length > 0 ? chunkUsages : null,
      authorVendor: routing.authorVendor,
      reviewerVendor: routing.reviewerVendor,
      reviewerModel,
      crossVendor: routing.crossVendor,
      effort: routing.effort,
      chunkCount,
      truncatedBytes,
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
    authorVendor: receipt.authorVendor ?? null,
    reviewerVendor: receipt.reviewerVendor,
    reviewerModel: receipt.reviewerModel,
    effort: receipt.effort,
    chunkCount: Number(receipt.chunkCount),
    truncatedBytes: Number(receipt.truncatedBytes),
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
  if (!state.ok) throw new Error(`Cannot write AI review receipt: ${state.error}`);
  const status = verdict?.status;
  if (!VALID_REVIEW_STATUSES.has(status)) throw new Error(`Invalid AI review verdict status: ${String(status)}`);

  const resolveCount = (list, num) =>
    Array.isArray(list) ? list.length : Number.isInteger(num) && num >= 0 ? num : 0;
  const blockerCount = resolveCount(verdict?.blockers, verdict?.blockerCount);
  const warningCount = resolveCount(verdict?.warnings, verdict?.warningCount);
  if (!isConsistentVerdictCounts(status, blockerCount, warningCount)) {
    throw new Error(
      `Inconsistent AI review receipt counts for status=${status}: blockerCount=${blockerCount}, warningCount=${warningCount}`,
    );
  }

  const meta = verdict?.meta ?? {};
  const reviewerVendor = String(opts.reviewerVendor ?? meta.reviewerVendor ?? "auto").trim();
  const reviewerModel = String(opts.reviewerModel ?? meta.reviewerModel ?? "default").trim();
  const effort = String(opts.effort ?? meta.effort ?? DEFAULT_EFFORT).trim();
  const chunkCount = opts.chunkCount ?? meta.chunkCount ?? 1;
  const truncatedBytes = opts.truncatedBytes ?? meta.truncatedBytes ?? 0;
  if (!reviewerVendor || !reviewerModel || !effort) {
    throw new Error("AI review receipt requires non-empty reviewerVendor, reviewerModel, and effort");
  }
  if (!Number.isInteger(chunkCount) || chunkCount < 1) {
    throw new Error(`Invalid AI review receipt chunkCount: ${String(chunkCount)}`);
  }
  if (!Number.isInteger(truncatedBytes) || truncatedBytes < 0) {
    throw new Error(`Invalid AI review receipt truncatedBytes: ${String(truncatedBytes)}`);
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
    reviewerVendor,
    reviewerModel,
    effort,
    chunkCount,
    truncatedBytes,
    finishedAt: new Date().toISOString(),
    digest: "",
  };
  if (opts.authorVendor ?? meta.authorVendor) {
    receipt.authorVendor = String(opts.authorVendor ?? meta.authorVendor).trim();
  }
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
  if (!fs.existsSync(absPath)) return { status: "missing" };
  const state = currentState ?? computeWorktreeState(rootDir);
  if (!state || !state.ok) return { status: "stale" };
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(absPath, "utf8")); } catch { return { status: "stale" }; }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { status: "stale" };
  if (parsed.schemaVersion !== AI_REVIEW_RECEIPT_SCHEMA_VERSION) return { status: "stale" };
  if (typeof parsed.reviewedTreeHash !== "string" || !/^[0-9a-f]{40,64}$/.test(parsed.reviewedTreeHash)) {
    return { status: "stale" };
  }
  const hasValidStrings =
    typeof parsed.reviewerVendor === "string" &&
    parsed.reviewerVendor.length > 0 &&
    typeof parsed.reviewerModel === "string" &&
    parsed.reviewerModel.length > 0 &&
    typeof parsed.effort === "string" &&
    parsed.effort.length > 0;
  if (!hasValidStrings) return { status: "stale" };
  if (!Number.isInteger(parsed.chunkCount) || parsed.chunkCount < 1) return { status: "stale" };
  if (!Number.isInteger(parsed.truncatedBytes) || parsed.truncatedBytes !== 0) return { status: "stale" };
  const expectedDigest = computeAiReviewReceiptDigest(parsed);
  if (typeof parsed.digest !== "string" || parsed.digest !== expectedDigest) return { status: "stale" };
  const currentTreeHash = state.worktreeTreeHash ?? state.worktreeFingerprint;
  if (parsed.reviewedTreeHash !== currentTreeHash) return { status: "stale" };
  if (!VALID_REVIEW_STATUSES.has(parsed.status)) return { status: "stale" };
  if (!Number.isInteger(parsed.blockerCount) || parsed.blockerCount < 0) return { status: "stale" };
  if (!Number.isInteger(parsed.warningCount) || parsed.warningCount < 0) return { status: "stale" };
  if (!isConsistentVerdictCounts(parsed.status, parsed.blockerCount, parsed.warningCount)) return { status: "stale" };
  const finishedMs = Date.parse(String(parsed.finishedAt ?? ""));
  if (!Number.isFinite(finishedMs) || finishedMs > Date.now() + 5 * 60 * 1000) return { status: "stale" };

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

  const meta = verdict.meta ?? {};
  const metaLabel = `vendor=${meta.reviewerVendor ?? "auto"} model=${meta.reviewerModel ?? "default"} effort=${meta.effort ?? DEFAULT_EFFORT} chunks=${meta.chunkCount ?? diffContext.chunkCount ?? 1} truncated=${meta.truncatedBytes ?? diffContext.truncatedBytes ?? 0}B`;
  const header = `[review:ai] ${verdict.status.toUpperCase()} — ${verdict.blockers.length} blocker(s), ${verdict.warnings.length} warning(s) | ${metaLabel} (${diffContext.scopeLabel})`;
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
  --author-vendor <name>     Author vendor for cross-vendor routing (or WXTZ_AUTHOR_VENDOR)
  --reviewer-vendor <name>   Reviewer vendor override (or WXTZ_REVIEWER_VENDOR)
  --reviewer-model <name>    Reviewer model override (or WXTZ_REVIEWER_MODEL / AI_REVIEW_MODEL)
  --model <name>             Alias for --reviewer-model (or AI_REVIEW_MODEL env var)
  --effort <level>           Set reasoning effort level (default: ${DEFAULT_EFFORT}, or AI_REVIEW_EFFORT)
  --timeout <dur>            Set agy --print-timeout (default: ${DEFAULT_TIMEOUT})
  --max-diff-bytes <n>       Max diff bytes per review chunk (default: ${DEFAULT_MAX_DIFF_BYTES})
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
  const routing = resolveReviewerRouting(opts);
  const verdict = runReviewChunks(diffContext, {
    routing,
    invokeChunk(prompt) {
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
      if (routing.modelArg) agyArgs.push("--model", routing.modelArg);
      if (routing.effort) agyArgs.push("--effort", routing.effort);
      agyArgs.push("-p", prompt);

      const proc = spawnSync(opts.agyBin, agyArgs, {
        cwd: rootDir,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });

      return proc.error
        ? makeRunnerError(`Failed to spawn ${opts.agyBin}: ${proc.error.message}`, "")
        : evaluateAiReviewOutput({
            exitCode: proc.status ?? 1,
            stdout: proc.stdout ?? "",
            stderr: proc.stderr ?? "",
          });
    },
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
        writeAiReviewReceipt(rootDir, verdict, {
          worktreeState: postState,
          baseRef: opts.base,
          authorVendor: verdict.meta.authorVendor,
          reviewerVendor: verdict.meta.reviewerVendor,
          reviewerModel: verdict.meta.reviewerModel,
          effort: verdict.meta.effort,
          chunkCount: verdict.meta.chunkCount,
          truncatedBytes: verdict.meta.truncatedBytes,
        });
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

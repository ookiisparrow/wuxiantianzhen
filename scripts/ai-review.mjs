#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyAiReviewGate,
  extractChangedFilesFromSummary,
  validateGateFinding,
} from "./ai-review-gate.mjs";
import {
  AI_REVIEW_RECEIPT_REL_PATH,
  AI_REVIEW_RECEIPT_SCHEMA_VERSION,
  DEFAULT_CLAUDE_REVIEW_MODEL,
  DEFAULT_EFFORT,
  computeAiReviewReceiptDigest,
  computeDiffPatchId,
  evaluateAiReviewReceipt,
  getAiReviewReceiptPath,
  hasGitHead,
  runGit,
  writeAiReviewReceipt,
} from "./ai-review-receipt.mjs";
import {
  computeWorktreeState,
  isMainModule,
  resolveCommitSha,
  resolveGitToplevel,
} from "./verify-receipt.mjs";

export {
  AI_REVIEW_RECEIPT_REL_PATH,
  AI_REVIEW_RECEIPT_SCHEMA_VERSION,
  DEFAULT_EFFORT,
  applyAiReviewGate,
  computeAiReviewReceiptDigest,
  computeDiffPatchId,
  evaluateAiReviewReceipt,
  getAiReviewReceiptPath,
  writeAiReviewReceipt,
};

export const DEFAULT_TIMEOUT = "180s";
export const DEFAULT_MAX_DIFF_BYTES = 60000;
export const DEFAULT_HIGH_RISK_MODEL = DEFAULT_CLAUDE_REVIEW_MODEL;

const VENDOR_ALIASES = new Map([["anthropic", "anthropic"], ["claude", "anthropic"], ["google", "google"], ["gemini", "google"], ["openai", "openai"], ["gpt", "openai"], ["codex", "openai"]]);
const MODEL_ALIASES = new Map([["opus", "claude-opus-5-5"], ["claude-opus", "claude-opus-5-5"], ["sonnet", "claude-sonnet-5-5"], ["claude-sonnet", "claude-sonnet-5-5"]]);
const AGY_EFFORT_SUFFIX_RE = /^(claude-(?:opus|sonnet)-5-5|gemini-(?:4-(?:neon|carbon|hydrogen)|helium))-(low|medium|high|xhigh)$/i;
const CLAUDE_5_5_MODEL_RE = /^claude-(?:opus|sonnet)-5-5$/i;
const DISABLE_HIGH_RISK_TOKENS = new Set(["default", "auto", "off", "none"]);
const CROSS_VENDOR_PRIORITY = Object.freeze(["anthropic", "google", "openai"]);
const NON_PROD_TEST_FILE_RE = /(?:^|\/)(?:__tests__|__repro__)\/|\.test\.(?:[cm]?[tj]s|[tj]sx)$/;
const HIGH_RISK_GUARD_TEST_RE = /^(?:scripts\/(?:audit|hooks|lint|formal)\/__tests__\/|packages\/[^/]+\/src\/__tests__\/[^/]*(?:guard|bypass|ratchet|hygiene)[^/]*\.test\.(?:[cm]?[tj]s|[tj]sx)$)/;
const HIGH_RISK_FILE_RE = /^(?:packages\/cloud\/src\/(?:services|kit|runtime|ports)\/|packages\/workstation\/src\/(?:drivers|ego|writers|kernel)\/|packages\/workstation\/src\/stateStore\.ts$|formal\/|scripts\/(?:formal|audit|hooks)\/|scripts\/(?:(?:ci-)?ai-review(?:-[a-z0-9-]+)?|pre-push-guard|pr-merge|release-deploy)\.mjs$|scripts\/ai-review-schema\.json$|\.githooks\/|\.github\/workflows\/)/;
const NON_FALLBACK_ERROR_RE = /invalid model selection|not recognized as a known model|conflicts with --effort|Invalid structured_output|Failed to spawn/i;
const QUOTA_OR_CAPACITY_ERROR_RE = /third-party quota|quota (?:reached|exceeded|exhausted|limit)|out of (?:quota|prepaid ai credits)|insufficient (?:quota|credits)|credit balance|spending limit reached|pay-as-you-go usage not enabled|third-party models? (?:are |is )?(?:unavailable|disabled|not enabled)|resource_exhausted|rate[ _-]limit(?:ed)?|too many requests|\bhttp 429\b|\bstatus(?:\s+code)?\s*[:=]?\s*429\b|model capacity|overloaded/i;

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
  if (m === "opus" || m === "sonnet" || m.includes("claude") || m.includes("anthropic")) return "anthropic";
  if (m.includes("gemini") || m.includes("google")) return "google";
  if (m.startsWith("gpt-") || /^o[134](?:-|$)/.test(m) || m.includes("codex") || m.includes("openai")) {
    return "openai";
  }
  return null;
}

function normalizeModelSpec(rawModel) {
  const trimmed = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!trimmed) return { isExplicitDefault: false, modelArg: null, embeddedEffort: null };
  const lower = trimmed.toLowerCase();
  if (lower === "default" || lower === "auto") return { isExplicitDefault: true, modelArg: null, embeddedEffort: null };
  if (MODEL_ALIASES.has(lower)) return { isExplicitDefault: false, modelArg: MODEL_ALIASES.get(lower), embeddedEffort: null };
  const suffixed = AGY_EFFORT_SUFFIX_RE.exec(trimmed);
  if (suffixed) return { isExplicitDefault: false, modelArg: suffixed[1].toLowerCase(), embeddedEffort: suffixed[2].toLowerCase() };
  return { isExplicitDefault: false, modelArg: trimmed, embeddedEffort: null };
}

function clampClaudeEffort(modelArg, effort) {
  if (!modelArg || !CLAUDE_5_5_MODEL_RE.test(modelArg)) return effort;
  if (effort === "xhigh" || effort === "max") return "high";
  if (effort === "none") return "low";
  return effort;
}

export function resolveReviewerRouting(opts = {}) {
  const authorVendor = normalizeVendorName(opts.authorVendor ?? process.env.WXTZ_AUTHOR_VENDOR ?? null);
  const explicitReviewerVendor = normalizeVendorName(opts.reviewerVendor ?? process.env.WXTZ_REVIEWER_VENDOR ?? null);
  const rawExplicitModel = opts.reviewerModel ?? opts.model ?? process.env.WXTZ_REVIEWER_MODEL ?? process.env.AI_REVIEW_MODEL ?? null;
  const explicitTrimmed = typeof rawExplicitModel === "string" ? rawExplicitModel.trim() : "";
  const envEffort = process.env.AI_REVIEW_EFFORT?.trim() || "";
  const optEffort = typeof opts.effort === "string" ? opts.effort.trim() : "";
  const hasExplicitEffort = typeof opts.explicitEffort === "boolean" ? opts.explicitEffort : Boolean(optEffort || envEffort);
  const rawEffort = optEffort || envEffort || DEFAULT_EFFORT;

  let tier = "standard";
  let modelArg = null;
  let effort = rawEffort;

  if (explicitTrimmed.length > 0) {
    const spec = normalizeModelSpec(explicitTrimmed);
    tier = "explicit";
    modelArg = spec.isExplicitDefault ? null : spec.modelArg;
    effort = clampClaudeEffort(modelArg, !hasExplicitEffort && spec.embeddedEffort ? spec.embeddedEffort : rawEffort);
  } else if (opts.highRisk) {
    const rawHr = opts.highRiskModel ?? process.env.WXTZ_HIGH_RISK_REVIEWER_MODEL ?? process.env.AI_REVIEW_HIGH_RISK_MODEL ?? DEFAULT_HIGH_RISK_MODEL;
    const hrTrimmed = typeof rawHr === "string" ? rawHr.trim() : "";
    if (hrTrimmed.length > 0 && !DISABLE_HIGH_RISK_TOKENS.has(hrTrimmed.toLowerCase())) {
      const spec = normalizeModelSpec(hrTrimmed);
      const hrVendor = inferVendorFromModel(spec.modelArg);
      const matchesExplicitVendor = !explicitReviewerVendor || !hrVendor || hrVendor === explicitReviewerVendor;
      const avoidsSelfReview = !authorVendor || !hrVendor || hrVendor !== authorVendor;
      if (!spec.isExplicitDefault && spec.modelArg && matchesExplicitVendor && avoidsSelfReview) {
        tier = "high-risk";
        modelArg = spec.modelArg;
        effort = clampClaudeEffort(modelArg, !hasExplicitEffort && spec.embeddedEffort ? spec.embeddedEffort : rawEffort);
      }
    }
  }

  const inferredVendor = inferVendorFromModel(modelArg);
  let reviewerVendor = explicitReviewerVendor ?? inferredVendor;
  if (!reviewerVendor && authorVendor) reviewerVendor = CROSS_VENDOR_PRIORITY.find((v) => v !== authorVendor) ?? "cross-default";
  if (!reviewerVendor) reviewerVendor = "auto";

  const reviewerModel = modelArg ?? "default";
  const crossVendor = Boolean(authorVendor && reviewerVendor && reviewerVendor !== "auto" && authorVendor !== reviewerVendor);
  const fallbackEnabled = opts.fallbackOnQuota !== false && process.env.AI_REVIEW_NO_FALLBACK !== "1";
  const isThirdParty = Boolean(modelArg && (inferredVendor === "anthropic" || inferredVendor === "openai"));
  const fallback = isThirdParty && fallbackEnabled
    ? { reviewerVendor: "google", reviewerModel: "default", modelArg: null, effort: clampClaudeEffort(DEFAULT_HIGH_RISK_MODEL, effort) }
    : null;

  return { authorVendor, reviewerVendor, reviewerModel, modelArg, effort, crossVendor, tier, fallback };
}

const VALUE_FLAG_HANDLERS = new Map([
  ["--base", (opts, value) => { opts.base = value; }],
  ["--model", (opts, value) => { opts.model = value; opts.reviewerModel = value; }],
  ["--reviewer-model", (opts, value) => { opts.model = value; opts.reviewerModel = value; }],
  ["--high-risk-model", (opts, value) => { opts.highRiskModel = value; }],
  ["--author-vendor", (opts, value) => { opts.authorVendor = value; }],
  ["--reviewer-vendor", (opts, value) => { opts.reviewerVendor = value; }],
  ["--effort", (opts, value) => { opts.effort = value; opts.explicitEffort = true; }],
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
  const envEffort = process.env.AI_REVIEW_EFFORT?.trim() || "";
  const opts = {
    cached: false,
    base: null,
    model: explicitModel,
    reviewerModel: explicitModel,
    highRiskModel: process.env.WXTZ_HIGH_RISK_REVIEWER_MODEL || process.env.AI_REVIEW_HIGH_RISK_MODEL || null,
    authorVendor: process.env.WXTZ_AUTHOR_VENDOR || null,
    reviewerVendor: process.env.WXTZ_REVIEWER_VENDOR || null,
    effort: envEffort || DEFAULT_EFFORT,
    explicitEffort: envEffort.length > 0,
    fallbackOnQuota: process.env.AI_REVIEW_NO_FALLBACK !== "1",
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
    } else if (arg === "--no-fallback") {
      opts.fallbackOnQuota = false;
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

    if (buf.length === 0) {
      diffChunks.push(`diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n`);
      continue;
    }

    const text = buf.toString("utf8");
    const rawLines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
    const prefixed = rawLines.map((line) => `+${line}`).join("\n");
    diffChunks.push(
      `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${rawLines.length} @@\n${prefixed}\n`,
    );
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
  for (const rawLine of String(filesSummary ?? "").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cols = line.split("\t");
    const candidates = cols.length > 1 ? cols.slice(1) : [cols[0]];
    for (const rawPath of candidates) {
      const cleaned = rawPath
        .replace(/ \(untracked\)$/, "")
        .replace(/\\/g, "/")
        .replace(/^\.\//, "");
      if (!cleaned) continue;
      if (HIGH_RISK_GUARD_TEST_RE.test(cleaned)) return true;
      if (NON_PROD_TEST_FILE_RE.test(cleaned)) continue;
      if (HIGH_RISK_FILE_RE.test(cleaned)) return true;
    }
  }
  return false;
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
    "You are performing a strict READ-ONLY single-turn code review for the wuxiantianzhen repository (follow .github/REVIEW_POLICY.md).",
    "RULES:",
    "- Do NOT call any tools, do NOT read extra files, do NOT modify any files, and do NOT run any commands.",
    "- Base your review strictly on the CHANGED FILES and GIT DIFF provided below, and return ONLY JSON conforming to the provided JSON Schema in a single turn.",
    "- Convergence goal: approve when the diff leaves the codebase healthier with no unacceptable new risk. Returning `findings: []` is the best outcome when no real introduced defect exists; do not invent or pad findings.",
    "- Do NOT report formatting, lint, style, or TypeScript compile nits (those are already enforced by `npm run verify`).",
    "- Classify `scope` FIRST for every finding: use `introduced` if this diff creates or worsens the issue (including breaking untouched callers or weakening tests/guards); use `preexisting` if the defect already existed unchanged before this diff.",
    "- Never mark `scope: \"preexisting\"` as `blocker` (`AGENTS.md` §2 forbids unrelated old-code edits in feature PRs). Preexisting findings are always preserved as `warning` (never dropped) for follow-up Issue creation.",
    "- Architecture boundary: `packages/cloud/src/routes/*.ts` and `kit/parse.ts` enforce boundary auth and input validation. Do NOT speculate about missing auth or validation inside internal `services/*` functions when callers sit outside this `-U3` diff.",
    "- Use `blocker` ONLY for introduced real bugs, security/auth bypasses, secret leaks, data loss/corruption, broken state-machine/ledger/dispatch-reship invariants, build/CI/deploy breakage, or hard business redlines.",
    "- Use `warning` for preexisting debt, non-blocking edge cases, missing tests, or docs/skill drift.",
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

function extractEnvelopeError(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed.startsWith("{")) return "";
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed?.error === "string" ? parsed.error.trim() : "";
  } catch {
    return "";
  }
}

function mergeErrorText(stderr, envelopeError) {
  const base = String(stderr ?? "").trim();
  const extra = String(envelopeError ?? "").trim();
  if (!extra) return String(stderr ?? "");
  if (!base) return extra;
  return base.includes(extra) ? String(stderr ?? "") : `${base}\n${extra}`;
}

export function isThirdPartyQuotaError(verdict) {
  if (!verdict || verdict.kind !== "runner_error") return false;
  const haystack = `${verdict.reason ?? ""}\n${verdict.stderr ?? ""}`;
  if (NON_FALLBACK_ERROR_RE.test(haystack)) return false;
  return QUOTA_OR_CAPACITY_ERROR_RE.test(haystack);
}

export function evaluateAiReviewOutput(raw) {
  const exitCode = Number(raw?.exitCode ?? 1);
  const stdout = String(raw?.stdout ?? "");
  const stderr = String(raw?.stderr ?? "");

  if (exitCode !== 0) {
    return makeRunnerError(`agy exited with non-zero status ${exitCode}`, mergeErrorText(stderr, extractEnvelopeError(stdout)));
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
  if (envelope.status !== "SUCCESS") {
    return makeRunnerError(
      `agy envelope status was not SUCCESS (got ${String(envelope.status)})`,
      mergeErrorText(stderr, typeof envelope.error === "string" ? envelope.error : ""),
    );
  }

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

  const validatedFindings = [];
  for (let i = 0; i < payload.findings.length; i += 1) {
    const check = validateGateFinding(payload.findings[i], i);
    if (!check.ok) {
      return makeRunnerError(`Invalid structured_output schema: ${check.error}`, stderr);
    }
    validatedFindings.push(check.finding);
  }

  const gated = applyAiReviewGate(validatedFindings);

  return {
    kind: "reviewed",
    ok: gated.ok,
    exitCode: gated.exitCode,
    status: gated.status,
    summary: payload.summary,
    findings: gated.findings,
    blockers: gated.blockers,
    warnings: gated.warnings,
    meta: {
      durationSeconds:
        typeof envelope.duration_seconds === "number" && Number.isFinite(envelope.duration_seconds)
          ? envelope.duration_seconds
          : null,
      usage: envelope.usage ?? null,
      model: typeof envelope.model === "string" && envelope.model.trim().length > 0 ? envelope.model.trim() : null,
      downgradedCount: gated.downgradedCount,
    },
  };
}

export function runReviewChunks(diffContext, opts = {}) {
  const overallHighRisk = isHighRiskFilesSummary(diffContext.filesSummary);
  const primaryRouting = opts.routing ?? resolveReviewerRouting({ ...opts, highRisk: overallHighRisk });
  const standardRouting = primaryRouting.tier === "high-risk"
    ? resolveReviewerRouting({ ...opts, reviewerModel: null, model: null, highRisk: false })
    : primaryRouting;
  const chunks = Array.isArray(diffContext.chunks) && diffContext.chunks.length > 0
    ? diffContext.chunks
    : [{ index: 1, total: 1, packageKey: "all", files: [], filesSummary: diffContext.filesSummary ?? "", diffText: diffContext.diffText ?? "", bytes: Buffer.byteLength(diffContext.diffText ?? "", "utf8"), partIndex: 1, partCount: 1 }];
  const chunkCount = chunks.length;
  const truncatedBytes = Number(diffContext.truncatedBytes ?? 0);
  const invokeChunk = opts.invokeChunk;
  const seenFindings = new Set();
  const findings = [];
  const summaries = [];
  const chunkUsages = [];
  const usedVendors = [];
  const usedModels = [];
  const pushUnique = (arr, val) => { if (val && !arr.includes(val)) arr.push(val); };
  let totalDurationSeconds = 0;
  let hasDuration = false;
  let detectedModel = null;
  let highRiskFallbackRouting = null;
  let fallbackUsed = false;
  let fallbackFrom = null;
  let fallbackNoticeText = null;
  let anyCrossVendor = false;

  for (const chunk of chunks) {
    const prompt = buildReviewPrompt(diffContext, chunk);
    const chunkIsHighRisk = chunk.filesSummary ? isHighRiskFilesSummary(chunk.filesSummary) : overallHighRisk;
    let chunkRouting = primaryRouting.tier === "high-risk"
      ? (chunkIsHighRisk ? (highRiskFallbackRouting ?? primaryRouting) : standardRouting)
      : (highRiskFallbackRouting ?? primaryRouting);
    let chunkVerdict = invokeChunk(prompt, chunk, chunkRouting);
    if ((!chunkVerdict || chunkVerdict.kind !== "reviewed") && !highRiskFallbackRouting && chunkRouting.fallback && isThirdPartyQuotaError(chunkVerdict)) {
      fallbackUsed = true;
      fallbackFrom = chunkRouting.reviewerModel;
      const reasonLine = String(chunkVerdict.stderr || chunkVerdict.reason || "quota exhausted").split("\n")[0].trim().slice(0, 160);
      const notice = `第三方模型 ${fallbackFrom} 配额不足或暂不可用（${reasonLine}），已自动回退至默认 Gemini 模型继续审查。`;
      fallbackNoticeText = notice;
      if (typeof opts.onFallback === "function") {
        opts.onFallback({ chunkIndex: chunk.index, chunkTotal: chunk.total, fromModel: fallbackFrom, toModel: chunkRouting.fallback.reviewerModel, reason: reasonLine, notice });
      }
      highRiskFallbackRouting = {
        ...chunkRouting,
        ...chunkRouting.fallback,
        tier: "fallback",
        fallback: null,
        crossVendor: Boolean(chunkRouting.authorVendor && chunkRouting.fallback.reviewerVendor !== "auto" && chunkRouting.authorVendor !== chunkRouting.fallback.reviewerVendor),
      };
      chunkRouting = highRiskFallbackRouting;
      chunkVerdict = invokeChunk(prompt, chunk, chunkRouting);
    }
    if (!chunkVerdict || chunkVerdict.kind !== "reviewed") {
      return chunkVerdict ?? makeRunnerError(`Chunk ${chunk.index}/${chunk.total} returned invalid verdict`, "");
    }
    if (chunkVerdict.summary) {
      summaries.push(chunkCount > 1 ? `[chunk ${chunk.index}/${chunk.total} ${chunk.packageKey}] ${chunkVerdict.summary}` : chunkVerdict.summary);
    }
    for (const f of chunkVerdict.findings ?? []) {
      const key = `${f.scope}|${f.severity}|${f.file}|${f.line ?? ""}|${f.category}|${f.title}`;
      if (seenFindings.has(key)) continue;
      seenFindings.add(key);
      findings.push(f);
    }
    if (typeof chunkVerdict.meta?.durationSeconds === "number") { totalDurationSeconds += chunkVerdict.meta.durationSeconds; hasDuration = true; }
    if (chunkVerdict.meta?.usage !== null && chunkVerdict.meta?.usage !== undefined) chunkUsages.push(chunkVerdict.meta.usage);
    const chunkDetected = typeof chunkVerdict.meta?.model === "string" && chunkVerdict.meta.model.length > 0 ? chunkVerdict.meta.model : null;
    if (!detectedModel && chunkDetected) detectedModel = chunkDetected;
    const effModel = chunkRouting.modelArg ?? chunkDetected ?? chunkRouting.reviewerModel;
    const effVendor = fallbackUsed && chunkRouting === highRiskFallbackRouting
      ? (inferVendorFromModel(chunkDetected) ?? chunkRouting.reviewerVendor)
      : chunkRouting.reviewerVendor;
    pushUnique(usedModels, effModel);
    pushUnique(usedVendors, effVendor);
    if (chunkRouting.crossVendor) anyCrossVendor = true;
  }

  if (fallbackUsed) {
    const targetFile = chunks.find((c) => Array.isArray(c.files) && c.files.length > 0)?.files[0] || "scripts/ai-review.mjs";
    const selfReviewNote = primaryRouting.authorVendor && !anyCrossVendor
      ? ` Author vendor (${primaryRouting.authorVendor}) matches fallback vendor, so cross-vendor separation was degraded.`
      : "";
    findings.push({
      scope: "introduced",
      severity: "warning",
      file: targetFile,
      category: "other",
      title: `Quota fallback degraded review from ${fallbackFrom} to default Gemini`,
      detail: `${fallbackNoticeText ?? `Third-party quota exhausted on ${fallbackFrom}.`}${selfReviewNote}`,
      suggestion: "Re-run npm run review:ai after third-party quota resets (or pass --no-fallback) when strict cross-vendor sign-off is required.",
    });
  }

  const changedFiles = diffContext.filesSummary
    ? extractChangedFilesFromSummary(diffContext.filesSummary)
    : null;
  const gated = applyAiReviewGate(findings, { changedFiles });
  const singlePrimary = usedModels.length <= 1 && !fallbackUsed;
  const reviewerVendor = singlePrimary ? primaryRouting.reviewerVendor : usedVendors.join("+") || primaryRouting.reviewerVendor;
  const reviewerModel = singlePrimary
    ? (primaryRouting.modelArg ?? detectedModel ?? primaryRouting.reviewerModel)
    : usedModels.join("+") || (primaryRouting.modelArg ?? detectedModel ?? primaryRouting.reviewerModel);
  const crossVendor = singlePrimary ? primaryRouting.crossVendor : anyCrossVendor;
  const effort = singlePrimary ? primaryRouting.effort : (highRiskFallbackRouting ?? primaryRouting).effort;

  return {
    kind: "reviewed",
    ok: gated.ok,
    exitCode: gated.exitCode,
    status: gated.status,
    summary: summaries.join(" | "),
    findings: gated.findings,
    blockers: gated.blockers,
    warnings: gated.warnings,
    meta: {
      durationSeconds: hasDuration ? totalDurationSeconds : null,
      usage: chunkCount === 1 ? (chunkUsages[0] ?? null) : chunkUsages.length > 0 ? chunkUsages : null,
      authorVendor: primaryRouting.authorVendor,
      reviewerVendor,
      reviewerModel,
      crossVendor,
      effort,
      tier: fallbackUsed ? "fallback" : primaryRouting.tier,
      fallbackUsed,
      fallbackFrom,
      chunkCount,
      truncatedBytes,
      downgradedCount: gated.downgradedCount,
      outsideDiffFileCount: gated.outsideDiffFileCount,
    },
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
  const tierPart = meta.tier ? ` tier=${meta.tier}` : "";
  const fallbackPart = meta.fallbackFrom ? ` fallback=${meta.fallbackFrom}->${meta.reviewerModel ?? "default"}` : "";
  const metaLabel = `vendor=${meta.reviewerVendor ?? "auto"} model=${meta.reviewerModel ?? "default"}${tierPart}${fallbackPart} effort=${meta.effort ?? DEFAULT_EFFORT} chunks=${meta.chunkCount ?? diffContext.chunkCount ?? 1} truncated=${meta.truncatedBytes ?? diffContext.truncatedBytes ?? 0}B`;
  const header = `[review:ai] ${verdict.status.toUpperCase()} — ${verdict.blockers.length} blocker(s), ${verdict.warnings.length} warning(s) | ${metaLabel} (${diffContext.scopeLabel})`;
  const lines = [header, `Summary: ${verdict.summary}`];
  for (const f of verdict.findings) {
    const loc = f.line ? `${f.file}:${f.line}` : f.file;
    const sevLabel = f.downgradeReason
      ? `WARNING (downgraded from BLOCKER: ${f.downgradeReason})`
      : f.severity.toUpperCase();
    const outsideTag = f.outsideDiffFile ? " [outside-diff-file]" : "";
    lines.push(`- [${sevLabel}][${f.scope}][${f.category}] ${loc}${outsideTag} — ${f.title}`);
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
  --high-risk-model <name>   Auto model for high-risk paths (default: ${DEFAULT_HIGH_RISK_MODEL}; off/default disables)
  --no-fallback              Disable automatic Gemini fallback when third-party quota is exhausted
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
  const baseRef = !opts.cached && opts.base !== null ? String(opts.base).trim() : null;
  let prePatchReady = false;
  let preBaseCommit = null;
  let prePatchId = null;
  if (!opts.cached && preState?.ok) {
    try {
      preBaseCommit = baseRef ? resolveCommitSha(rootDir, baseRef) : null;
      if (!baseRef || preBaseCommit) {
        prePatchId = computeDiffPatchId(rootDir, { baseRef });
        prePatchReady = true;
      }
    } catch {
      prePatchReady = false;
    }
  }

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
  const routing = resolveReviewerRouting({ ...opts, highRisk: isHighRiskFilesSummary(diffContext.filesSummary) });
  const verdict = runReviewChunks(diffContext, {
    ...opts,
    routing,
    onFallback({ notice }) {
      console.error(`[review:ai] WARN — ${notice}`);
    },
    invokeChunk(prompt, _chunk, chunkRouting = routing) {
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
      if (chunkRouting.modelArg) agyArgs.push("--model", chunkRouting.modelArg);
      if (chunkRouting.effort) agyArgs.push("--effort", chunkRouting.effort);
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
      const postBaseCommit = baseRef ? resolveCommitSha(rootDir, baseRef) : null;
      const postPatchId =
        postState.ok && (!baseRef || postBaseCommit) ? computeDiffPatchId(rootDir, { baseRef }) : null;
      if (
        prePatchReady &&
        preState?.ok &&
        postState.ok &&
        postState.commit === preState.commit &&
        postState.worktreeTreeHash === preState.worktreeTreeHash &&
        postBaseCommit === preBaseCommit &&
        postPatchId === prePatchId &&
        (!baseRef || postBaseCommit !== null)
      ) {
        const diffScope = baseRef ? "base" : "worktree";
        writeAiReviewReceipt(rootDir, verdict, {
          worktreeState: postState,
          diffScope,
          baseRef,
          baseCommit: postBaseCommit,
          patchId: postPatchId,
          authorVendor: verdict.meta.authorVendor,
          reviewerVendor: verdict.meta.reviewerVendor,
          reviewerModel: verdict.meta.reviewerModel,
          effort: verdict.meta.effort,
          chunkCount: verdict.meta.chunkCount,
          truncatedBytes: verdict.meta.truncatedBytes,
        });
      } else {
        receiptSkippedReason = "审查期间检测到提交、基准分支或工作区内容发生变化，拒绝写入回执，请保持文件稳定后重跑 npm run review:ai。";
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

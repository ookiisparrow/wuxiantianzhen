import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { computeWorktreeState, resolveCommitSha, resolveCommitTreeHash } from "./verify-receipt.mjs";

export const AI_REVIEW_RECEIPT_REL_PATH = ".local-dev/ai-review-receipt.json";
export const AI_REVIEW_RECEIPT_SCHEMA_VERSION = 4;
export const DEFAULT_CLAUDE_REVIEW_MODEL = "claude-sonnet-5-5";
export const DEFAULT_EFFORT = "medium";

export const VALID_REVIEW_STATUSES = new Set(["pass", "warn", "block"]);

const HEX_HASH_RE = /^[0-9a-f]{40,64}$/;
const PATCH_ID_RE = /^sha256:[0-9a-f]{64}$/;
const VALID_QUOTA_SCOPES = new Set(["full", "high-risk-chunks"]);
const CLAUDE_MODEL_TOKEN_RE = /^(?:claude-|opus$|sonnet$)/i;
const RECEIPT_ARCHIVE_DIR_NAME = "wxtz-ai-review-receipts";
const DIFF_CANONICAL_FLAGS = Object.freeze([
  "diff",
  "--binary",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--src-prefix=a/",
  "--dst-prefix=b/",
]);

export function runGit(rootDir, args) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function hasGitHead(rootDir) {
  try {
    runGit(rootDir, ["rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

function runGitBuffer(rootDir, args, allowExitOne = false) {
  const proc = spawnSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: rootDir,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (proc.error) {
    throw new Error(`Failed to execute git ${args[0]}: ${proc.error.message}`);
  }
  const status = proc.status ?? 1;
  if (status !== 0 && !(allowExitOne && status === 1)) {
    throw new Error(`git ${args.join(" ")} failed (${status}): ${String(proc.stderr ?? "").trim()}`);
  }
  return proc.stdout ?? Buffer.alloc(0);
}

function tryMergeBase(rootDir, refA, refB) {
  const proc = spawnSync("git", ["merge-base", refA, refB], {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (proc.status !== 0) return null;
  const sha = String(proc.stdout ?? "").trim();
  return HEX_HASH_RE.test(sha) ? sha : null;
}

function isAncestorCommit(rootDir, ancestor, descendant) {
  const proc = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
    cwd: rootDir,
    stdio: ["ignore", "ignore", "ignore"],
  });
  return proc.status === 0;
}

function collectUntrackedDiffBuffers(rootDir) {
  const rawList = runGit(rootDir, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const relPaths = rawList
    .split("\0")
    .filter((p) => p.length > 0)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const chunks = [];
  for (const relPath of relPaths) {
    const absPath = path.join(rootDir, relPath);
    let st;
    try {
      st = fs.lstatSync(absPath);
    } catch {
      continue;
    }
    if (!st.isFile() && !st.isSymbolicLink()) continue;
    const diffBuf = runGitBuffer(
      rootDir,
      [
        "diff",
        "--no-index",
        "--binary",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--",
        "/dev/null",
        relPath,
      ],
      true,
    );
    if (diffBuf.length > 0) {
      chunks.push(diffBuf);
    }
  }
  return chunks;
}

function normalizeCanonicalDiff(canonicalDiff) {
  const raw = canonicalDiff.toString("latin1");
  const fileBlocks = [];
  const lines = raw.split("\n");
  let current = null;
  let inHunkOrBinary = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      if (current) fileBlocks.push(current);
      current = { key: line, lines: [line] };
      inHunkOrBinary = false;
      continue;
    }
    if (!current) {
      if (line.length > 0) {
        current = { key: "", lines: [line] };
      }
      continue;
    }
    if (!inHunkOrBinary && /^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]{6})?$/.test(line)) {
      continue;
    }
    if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line)) {
      inHunkOrBinary = true;
      current.lines.push("@@");
      continue;
    }
    if (line === "GIT binary patch") {
      inHunkOrBinary = true;
      current.lines.push(line);
      continue;
    }
    current.lines.push(line);
  }
  if (current) fileBlocks.push(current);

  const normalizedBlocks = fileBlocks
    .map((block) => {
      const trimmedLines = [...block.lines];
      while (trimmedLines.length > 0 && trimmedLines[trimmedLines.length - 1] === "") {
        trimmedLines.pop();
      }
      return { key: block.key, text: trimmedLines.join("\n") };
    })
    .filter((block) => block.text.length > 0);
  normalizedBlocks.sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : a.text < b.text ? -1 : a.text > b.text ? 1 : 0,
  );
  const joined = normalizedBlocks.map((b) => b.text).join("\n");
  return joined.length > 0 ? Buffer.from(joined, "latin1") : Buffer.alloc(0);
}

function normalizeAndHashDiffBuffers(parts) {
  const combinedParts = [];
  for (const buf of parts) {
    if (!buf || buf.length === 0) continue;
    combinedParts.push(buf);
    if (buf[buf.length - 1] !== 0x0a) {
      combinedParts.push(Buffer.from("\n"));
    }
  }
  const normalizedDiff = normalizeCanonicalDiff(Buffer.concat(combinedParts));
  if (normalizedDiff.length === 0) {
    return null;
  }
  return `sha256:${crypto.createHash("sha256").update(normalizedDiff).digest("hex")}`;
}

export function computeDiffPatchId(rootDir, opts = {}) {
  const cached = Boolean(opts.cached);
  const rawBase = opts.baseRef;
  const hasBase = rawBase !== undefined && rawBase !== null;
  if (cached && hasBase) {
    throw new Error("Cannot combine cached mode with baseRef");
  }

  const parts = [];
  if (cached) {
    parts.push(runGitBuffer(rootDir, [...DIFF_CANONICAL_FLAGS, "--cached"]));
  } else if (hasBase) {
    const baseRef = String(rawBase).trim();
    if (!baseRef || baseRef.startsWith("-")) {
      throw new Error(`Invalid baseRef: ${String(rawBase)}`);
    }
    const resolvedBase = resolveCommitSha(rootDir, baseRef);
    if (!resolvedBase) {
      throw new Error(`Unable to resolve baseRef commit: ${baseRef}`);
    }
    const headExists = hasGitHead(rootDir);
    const diffBase = headExists ? (tryMergeBase(rootDir, resolvedBase, "HEAD") ?? resolvedBase) : resolvedBase;
    parts.push(runGitBuffer(rootDir, [...DIFF_CANONICAL_FLAGS, diffBase]));
    parts.push(...collectUntrackedDiffBuffers(rootDir));
  } else {
    const headExists = hasGitHead(rootDir);
    parts.push(runGitBuffer(rootDir, [...DIFF_CANONICAL_FLAGS, headExists ? "HEAD" : "--cached"]));
    parts.push(...collectUntrackedDiffBuffers(rootDir));
  }

  return normalizeAndHashDiffBuffers(parts);
}

export function computeCommitRangePatchId(rootDir, baseRef, headRef) {
  const resolvedBase = resolveCommitSha(rootDir, baseRef);
  if (!resolvedBase) {
    throw new Error(`Unable to resolve baseRef commit: ${String(baseRef)}`);
  }
  const resolvedHead = resolveCommitSha(rootDir, headRef);
  if (!resolvedHead) {
    throw new Error(`Unable to resolve headRef commit: ${String(headRef)}`);
  }
  const diffBase = tryMergeBase(rootDir, resolvedBase, resolvedHead) ?? resolvedBase;
  const buf = runGitBuffer(rootDir, [...DIFF_CANONICAL_FLAGS, diffBase, resolvedHead]);
  return normalizeAndHashDiffBuffers([buf]);
}

export function resolveGitCommonDir(rootDir = process.cwd()) {
  try {
    const raw = runGit(rootDir, ["rev-parse", "--git-common-dir"]).trim();
    if (!raw) return null;
    return path.isAbsolute(raw) ? raw : path.resolve(rootDir, raw);
  } catch {
    return null;
  }
}

export function getArchivedAiReviewReceiptPath(rootDir, treeHash) {
  if (typeof treeHash !== "string" || !HEX_HASH_RE.test(treeHash)) return null;
  const commonDir = resolveGitCommonDir(rootDir);
  if (!commonDir) return null;
  return path.join(commonDir, RECEIPT_ARCHIVE_DIR_NAME, `${treeHash}.json`);
}

export function getAiReviewReceiptPath(rootDir = process.cwd()) {
  return path.join(rootDir, AI_REVIEW_RECEIPT_REL_PATH);
}

function writeFileAtomically(absPath, content) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, absPath);
}

export function computeAiReviewReceiptDigest(receipt) {
  const canonical = JSON.stringify({
    schemaVersion: receipt.schemaVersion,
    commit: receipt.commit,
    reviewedTreeHash: receipt.reviewedTreeHash,
    worktreeFingerprint: receipt.worktreeFingerprint,
    diffScope: receipt.diffScope ?? null,
    baseRef: receipt.baseRef ?? null,
    baseCommit: receipt.baseCommit ?? null,
    patchId: receipt.patchId ?? null,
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
    ...(receipt.quotaScope && receipt.quotaScope !== "full" ? { quotaScope: receipt.quotaScope } : {}),
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function isConsistentVerdictCounts(status, blockerCount, warningCount) {
  if (status === "pass") return blockerCount === 0 && warningCount === 0;
  if (status === "warn") return blockerCount === 0 && warningCount > 0;
  if (status === "block") return blockerCount > 0;
  return false;
}

function isValidPatchId(value) {
  return value === null || (typeof value === "string" && PATCH_ID_RE.test(value));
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

  const hasBaseRef = opts.baseRef !== undefined && opts.baseRef !== null;
  let diffScope = "worktree";
  let baseRef = null;
  let baseCommit = null;
  if (hasBaseRef) {
    const trimmed = String(opts.baseRef).trim();
    if (!trimmed || trimmed.startsWith("-")) {
      throw new Error(`Invalid AI review receipt baseRef: ${String(opts.baseRef)}`);
    }
    const resolved = opts.baseCommit ?? resolveCommitSha(rootDir, trimmed);
    if (typeof resolved !== "string" || !HEX_HASH_RE.test(resolved)) {
      throw new Error(`Unable to resolve AI review receipt baseCommit for baseRef=${trimmed}`);
    }
    diffScope = "base";
    baseRef = trimmed;
    baseCommit = resolved;
  }
  if (opts.diffScope !== undefined && opts.diffScope !== diffScope) {
    throw new Error(`Inconsistent AI review receipt diffScope=${String(opts.diffScope)} (expected ${diffScope})`);
  }

  const patchId = opts.patchId !== undefined ? opts.patchId : computeDiffPatchId(rootDir, { baseRef });
  if (!isValidPatchId(patchId)) {
    throw new Error(`Invalid AI review receipt patchId: ${String(patchId)}`);
  }

  const reviewedTreeHash = state.worktreeTreeHash ?? state.worktreeFingerprint;
  const receipt = {
    schemaVersion: AI_REVIEW_RECEIPT_SCHEMA_VERSION,
    commit: state.commit,
    reviewedTreeHash,
    worktreeFingerprint: reviewedTreeHash,
    diffScope,
    baseRef,
    baseCommit,
    patchId,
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
  const quotaScope = opts.quotaScope ?? meta.quotaScope;
  if (quotaScope !== undefined && quotaScope !== null) {
    if (!VALID_QUOTA_SCOPES.has(quotaScope)) {
      throw new Error(`Invalid AI review receipt quotaScope: ${String(quotaScope)}`);
    }
    if (quotaScope === "high-risk-chunks") {
      receipt.quotaScope = "high-risk-chunks";
    }
  }
  receipt.digest = computeAiReviewReceiptDigest(receipt);

  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  writeFileAtomically(getAiReviewReceiptPath(rootDir), serialized);
  try {
    const archivePath = getArchivedAiReviewReceiptPath(rootDir, reviewedTreeHash);
    if (archivePath) {
      writeFileAtomically(archivePath, serialized);
    }
  } catch {
  }
  return receipt;
}

export function writeArchivedCommitAiReviewReceipt(rootDir, verdict, opts = {}) {
  const resolvedHead = resolveCommitSha(rootDir, opts.headCommit);
  const resolvedBase = resolveCommitSha(rootDir, opts.baseCommit);
  const headTreeHash = resolvedHead ? resolveCommitTreeHash(rootDir, resolvedHead) : null;
  if (!resolvedHead || !resolvedBase || !headTreeHash) {
    throw new Error("Unable to resolve headCommit or baseCommit for archived AI review receipt");
  }
  const status = verdict?.status;
  if (!VALID_REVIEW_STATUSES.has(status)) {
    throw new Error(`Invalid AI review verdict status: ${String(status)}`);
  }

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

  const rawBaseRef = String(opts.baseRef ?? resolvedBase).trim();
  if (!rawBaseRef || rawBaseRef.startsWith("-")) {
    throw new Error(`Invalid AI review receipt baseRef: ${String(opts.baseRef)}`);
  }
  const patchId = computeCommitRangePatchId(rootDir, resolvedBase, resolvedHead);
  if (!isValidPatchId(patchId)) {
    throw new Error(`Invalid AI review receipt patchId: ${String(patchId)}`);
  }

  const receipt = {
    schemaVersion: AI_REVIEW_RECEIPT_SCHEMA_VERSION,
    commit: resolvedHead,
    reviewedTreeHash: headTreeHash,
    worktreeFingerprint: headTreeHash,
    diffScope: "base",
    baseRef: rawBaseRef,
    baseCommit: resolvedBase,
    patchId,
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
  const quotaScope = opts.quotaScope ?? meta.quotaScope;
  if (quotaScope !== undefined && quotaScope !== null) {
    if (!VALID_QUOTA_SCOPES.has(quotaScope)) {
      throw new Error(`Invalid AI review receipt quotaScope: ${String(quotaScope)}`);
    }
    if (quotaScope === "high-risk-chunks") {
      receipt.quotaScope = "high-risk-chunks";
    }
  }
  receipt.digest = computeAiReviewReceiptDigest(receipt);

  const archivePath = getArchivedAiReviewReceiptPath(rootDir, headTreeHash);
  if (!archivePath) {
    throw new Error("Unable to resolve git common dir for archived AI review receipt");
  }
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  writeFileAtomically(archivePath, serialized);
  try {
    const wtState = computeWorktreeState(rootDir);
    if (wtState.ok && wtState.worktreeClean && (wtState.worktreeTreeHash ?? wtState.worktreeFingerprint) === headTreeHash) {
      writeFileAtomically(getAiReviewReceiptPath(rootDir), serialized);
    }
  } catch {
  }
  return { receipt, archivePath };
}

function validateParsedReceiptIntegrity(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (parsed.schemaVersion !== AI_REVIEW_RECEIPT_SCHEMA_VERSION) return false;
  if (typeof parsed.commit !== "string" || !HEX_HASH_RE.test(parsed.commit)) return false;
  if (typeof parsed.reviewedTreeHash !== "string" || !HEX_HASH_RE.test(parsed.reviewedTreeHash)) return false;
  if (parsed.diffScope === "base") {
    if (typeof parsed.baseRef !== "string" || parsed.baseRef.trim().length === 0) return false;
    if (typeof parsed.baseCommit !== "string" || !HEX_HASH_RE.test(parsed.baseCommit)) return false;
  } else if (parsed.diffScope === "worktree") {
    if (parsed.baseRef !== null || parsed.baseCommit !== null) return false;
  } else {
    return false;
  }
  if (!isValidPatchId(parsed.patchId)) return false;
  if (parsed.quotaScope !== undefined && !VALID_QUOTA_SCOPES.has(parsed.quotaScope)) return false;

  const hasValidStrings =
    typeof parsed.reviewerVendor === "string" &&
    parsed.reviewerVendor.length > 0 &&
    typeof parsed.reviewerModel === "string" &&
    parsed.reviewerModel.length > 0 &&
    typeof parsed.effort === "string" &&
    parsed.effort.length > 0;
  if (!hasValidStrings) return false;
  if (!Number.isInteger(parsed.chunkCount) || parsed.chunkCount < 1) return false;
  if (!Number.isInteger(parsed.truncatedBytes) || parsed.truncatedBytes !== 0) return false;
  const expectedDigest = computeAiReviewReceiptDigest(parsed);
  if (typeof parsed.digest !== "string" || parsed.digest !== expectedDigest) return false;
  if (!VALID_REVIEW_STATUSES.has(parsed.status)) return false;
  if (!Number.isInteger(parsed.blockerCount) || parsed.blockerCount < 0) return false;
  if (!Number.isInteger(parsed.warningCount) || parsed.warningCount < 0) return false;
  if (!isConsistentVerdictCounts(parsed.status, parsed.blockerCount, parsed.warningCount)) return false;
  const finishedMs = Date.parse(String(parsed.finishedAt ?? ""));
  if (!Number.isFinite(finishedMs) || finishedMs > Date.now() + 5 * 60 * 1000) return false;
  return true;
}

export function isGenuineClaudePassReceipt(receipt, { allowHighRiskOnly = false } = {}) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return false;
  if (receipt.quotaScope === "high-risk-chunks" && !allowHighRiskOnly) return false;
  if (receipt.status !== "pass" && receipt.status !== "warn") return false;
  if (receipt.blockerCount !== 0 || receipt.truncatedBytes !== 0) return false;
  if (typeof receipt.reviewerVendor !== "string" || typeof receipt.reviewerModel !== "string") return false;
  const vendors = receipt.reviewerVendor
    .split("+")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (vendors.length === 0 || !vendors.every((v) => v === "anthropic")) return false;
  const models = receipt.reviewerModel
    .split("+")
    .map((s) => s.trim())
    .filter(Boolean);
  if (models.length === 0 || !models.every((m) => CLAUDE_MODEL_TOKEN_RE.test(m))) return false;
  return true;
}

function isBaseWidened(rootDir, parsed, targetBaseCommit, targetHeadCommit) {
  const effectiveReviewedBase = parsed.diffScope === "base" ? parsed.baseCommit : parsed.commit;
  const reqMergeBase = tryMergeBase(rootDir, targetBaseCommit, targetHeadCommit) ?? targetBaseCommit;
  const revMergeBase = tryMergeBase(rootDir, effectiveReviewedBase, targetHeadCommit) ?? effectiveReviewedBase;
  return !isAncestorCommit(rootDir, revMergeBase, reqMergeBase);
}

export function evaluateAiReviewReceiptForCommit(rootDir, { headCommit, baseCommit, receiptPath = null }) {
  const resolvedHead = resolveCommitSha(rootDir, headCommit);
  const resolvedBase = resolveCommitSha(rootDir, baseCommit);
  const headTreeHash = resolvedHead ? resolveCommitTreeHash(rootDir, resolvedHead) : null;
  if (!resolvedHead || !resolvedBase || !headTreeHash) {
    return { ok: false, status: "stale", reason: "Unable to resolve headCommit or baseCommit locally" };
  }

  const candidatePaths = receiptPath
    ? [path.resolve(rootDir, receiptPath)]
    : [...new Set([getAiReviewReceiptPath(rootDir), getArchivedAiReviewReceiptPath(rootDir, headTreeHash)].filter(Boolean))];
  const existingPaths = candidatePaths.filter((p) => fs.existsSync(p));
  if (existingPaths.length === 0) {
    return { ok: false, status: "missing", reason: "No local Claude AI review receipt found for commit" };
  }

  for (const candidatePath of existingPaths) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
    } catch {
      continue;
    }
    if (!validateParsedReceiptIntegrity(parsed)) continue;
    const baseWidened = isBaseWidened(rootDir, parsed, resolvedBase, resolvedHead);
    if (baseWidened) continue;
    let matched = parsed.reviewedTreeHash === headTreeHash;
    if (!matched && parsed.patchId !== null) {
      try {
        const rangePatchId = computeCommitRangePatchId(rootDir, resolvedBase, resolvedHead);
        matched = rangePatchId !== null && rangePatchId === parsed.patchId;
      } catch {
        matched = false;
      }
    }
    if (matched) {
      return {
        ok: true,
        status: parsed.status,
        receipt: parsed,
        receiptPath: candidatePath,
      };
    }
  }

  return {
    ok: false,
    status: "stale",
    reason: "Local AI review receipt does not match PR HEAD tree or base range",
  };
}

export function evaluateAiReviewReceipt(rootDir, currentState = null, opts = {}) {
  const absPath = getAiReviewReceiptPath(rootDir);
  if (!fs.existsSync(absPath)) return { status: "missing" };
  const state = currentState ?? computeWorktreeState(rootDir);
  if (!state || !state.ok) return { status: "stale" };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(absPath, "utf8"));
  } catch {
    return { status: "stale" };
  }

  if (!validateParsedReceiptIntegrity(parsed)) return { status: "stale" };

  const currentTreeHash = state.worktreeTreeHash ?? state.worktreeFingerprint;
  const requestedBaseRef =
    typeof opts.baseRef === "string" && opts.baseRef.trim().length > 0 ? opts.baseRef.trim() : null;

  let baseWidened = false;
  if (requestedBaseRef) {
    if (requestedBaseRef.startsWith("-")) return { status: "stale" };
    const reqBaseCommit = resolveCommitSha(rootDir, requestedBaseRef);
    if (!reqBaseCommit) return { status: "stale" };
    baseWidened = isBaseWidened(rootDir, parsed, reqBaseCommit, state.commit);
  }

  let matched = parsed.reviewedTreeHash === currentTreeHash && !baseWidened;
  if (!matched && parsed.patchId !== null) {
    const patchBaseRef =
      requestedBaseRef ??
      (parsed.diffScope === "base" ? parsed.baseRef : null) ??
      (state.commit !== parsed.commit ? parsed.commit : null);
    if (patchBaseRef) {
      try {
        const currentPatchId = computeDiffPatchId(rootDir, { baseRef: patchBaseRef });
        matched = currentPatchId !== null && currentPatchId === parsed.patchId;
      } catch {
        matched = false;
      }
    }
  }
  if (!matched) return { status: "stale" };

  return {
    status: parsed.status,
    receipt: parsed,
  };
}

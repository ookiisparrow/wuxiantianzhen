#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import tty from "node:tty";
import { evaluateAiReviewReceipt } from "../ai-review.mjs";
import { evaluateVerifyReceipt, isMainModule, resolveCommitSha, resolveGitToplevel } from "../verify-receipt.mjs";
import { getTurnSnapshotPath, resolveFallbackCwd } from "./turn-snapshot-guard.mjs";

const PROD_CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|tla)$/;
const PACKAGE_UI_ASSET_RE = /^packages\/.+\.(?:wxml|wxss|wxs|css|scss|less|html)$/;
const MINIPROGRAM_CONFIG_RE = /^packages\/mp-(?:weaver|buyer)\/(?:app\.json|(?:pages|components)\/.+\.json)$/;
const NON_PROD_PATH_RES = [
  /(?:^|\/)(?:__tests__|__repro__)\//,
  /\.test\.(?:ts|tsx|js|jsx|mjs|cjs)$/,
  /^(?:docs|design)\//,
];
const PACKAGE_DIR_RE = /^packages\/([^/]+)\//;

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

function countFileLines(absPath) {
  try {
    const st = fs.lstatSync(absPath);
    if (!st.isFile() || st.size === 0) return 0;
    const buf = fs.readFileSync(absPath);
    const sample = buf.subarray(0, Math.min(buf.length, 8192));
    if (sample.includes(0)) return 0;
    const text = buf.toString("utf8");
    const lines = text.split("\n");
    return text.endsWith("\n") ? lines.length - 1 : lines.length;
  } catch {
    return 0;
  }
}

export function isProdCodePath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0) {
    return false;
  }
  const normalized = relPath.replace(/\\/g, "/");
  if (NON_PROD_PATH_RES.some((re) => re.test(normalized))) {
    return false;
  }
  return (
    PROD_CODE_EXT_RE.test(normalized) ||
    PACKAGE_UI_ASSET_RE.test(normalized) ||
    MINIPROGRAM_CONFIG_RE.test(normalized)
  );
}

const GUARDED_CONFIG_EXACT_SET = new Set([
  ".oxlintrc.json",
  "package.json",
  "AGENTS.md",
  "CLAUDE.md",
  ".github/CODEOWNERS",
  ".github/REVIEW_POLICY.md",
  ".agents/hooks.json",
  "scripts/ai-review-schema.json",
  "scripts/audit/ratchet-baseline.json",
]);
const GUARDED_CONFIG_RES = [
  /^tsconfig[^/]*\.json$/,
  /^packages\/[^/]+\/tsconfig[^/]*\.json$/,
  /^cloudbaserc[^/]*\.json$/,
  /^\.github\/workflows\/[^/]+\.ya?ml$/,
  /^\.githooks\/.+$/,
  /^\.agents\/rules\/.+$/,
  /^\.agents\/skills\/.+$/,
  /^scripts\/(?:ci-)?ai-review(?:-[a-z0-9-]+)?\.mjs$/,
];

export function isGuardedGateOrConfigPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0) {
    return false;
  }
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (GUARDED_CONFIG_EXACT_SET.has(normalized)) {
    return true;
  }
  return GUARDED_CONFIG_RES.some((re) => re.test(normalized));
}

function accumulateNumstat(numstatRaw, fileChurn, guardedConfigSet) {
  for (const entry of numstatRaw.split("\0")) {
    if (!entry) continue;
    const firstTab = entry.indexOf("\t");
    if (firstTab < 0) continue;
    const secondTab = entry.indexOf("\t", firstTab + 1);
    if (secondTab < 0) continue;
    const addedRaw = entry.slice(0, firstTab);
    const deletedRaw = entry.slice(firstTab + 1, secondTab);
    const relPath = entry.slice(secondTab + 1);
    if (isGuardedGateOrConfigPath(relPath)) {
      guardedConfigSet.add(relPath);
    }
    if (!isProdCodePath(relPath)) continue;

    const added = addedRaw === "-" ? 0 : Number.parseInt(addedRaw, 10) || 0;
    const deleted = deletedRaw === "-" ? 0 : Number.parseInt(deletedRaw, 10) || 0;
    fileChurn.set(relPath, (fileChurn.get(relPath) ?? 0) + added + deleted);
  }
}

export function classifyWorktreeComplexity(rootDir, opts = {}) {
  const fileChurn = new Map();
  const guardedConfigSet = new Set();
  const headExists = hasGitHead(rootDir);
  const baseCommit =
    typeof opts.baseCommit === "string" && opts.baseCommit.trim().length > 0
      ? resolveCommitSha(rootDir, opts.baseCommit.trim())
      : null;

  if (baseCommit && headExists) {
    // Compare directly from `baseCommit` to the current working tree (covers
    // both commits created during this turn and any remaining uncommitted edits).
    const numstatRaw = runGit(rootDir, ["diff", "--no-renames", "--numstat", "-z", baseCommit]);
    accumulateNumstat(numstatRaw, fileChurn, guardedConfigSet);
  } else {
    const numstatArgs = headExists
      ? ["diff", "--no-renames", "--numstat", "-z", "HEAD"]
      : ["diff", "--no-renames", "--cached", "--numstat", "-z"];
    const numstatRaw = runGit(rootDir, numstatArgs);
    accumulateNumstat(numstatRaw, fileChurn, guardedConfigSet);
  }

  const untrackedRaw = runGit(rootDir, ["ls-files", "--others", "--exclude-standard", "-z"]);
  for (const relPath of untrackedRaw.split("\0")) {
    if (!relPath) continue;
    if (isGuardedGateOrConfigPath(relPath)) {
      guardedConfigSet.add(relPath);
    }
    if (!isProdCodePath(relPath) || fileChurn.has(relPath)) continue;
    fileChurn.set(relPath, countFileLines(path.join(rootDir, relPath)));
  }

  const sortedFiles = [...fileChurn.keys()].sort();
  const sortedGuardedFiles = [...guardedConfigSet].sort();
  const packages = new Set();
  let prodCodeChurn = 0;
  for (const relPath of sortedFiles) {
    prodCodeChurn += fileChurn.get(relPath) ?? 0;
    const pkgMatch = relPath.match(PACKAGE_DIR_RE);
    if (pkgMatch && pkgMatch[1]) {
      packages.add(pkgMatch[1]);
    }
  }

  const prodCodeFiles = sortedFiles.length;
  const guardedConfigFiles = sortedGuardedFiles.length;
  const touchedPackages = packages.size;
  const isComplex =
    prodCodeFiles >= 3 ||
    (prodCodeFiles >= 1 && touchedPackages >= 2) ||
    prodCodeChurn >= 60 ||
    guardedConfigFiles >= 1;
  const sampleFiles = [...new Set([...sortedFiles, ...sortedGuardedFiles])].sort().slice(0, 5);

  return {
    isComplex,
    prodCodeFiles,
    prodCodeChurn,
    touchedPackages,
    guardedConfigFiles,
    sampleFiles,
  };
}

const TRANSCRIPT_CHUNK_BYTES = 4096;
const TRANSCRIPT_MAX_FIRST_LINE_BYTES = 512 * 1024;

export function isSubagentTranscript(transcriptPath) {
  if (typeof transcriptPath !== "string" || transcriptPath.trim().length === 0) {
    return false;
  }
  let fd;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const buf = Buffer.alloc(TRANSCRIPT_CHUNK_BYTES);
    const chunks = [];
    let offset = 0;
    let foundNewline = false;

    while (offset < TRANSCRIPT_MAX_FIRST_LINE_BYTES) {
      const toRead = Math.min(TRANSCRIPT_CHUNK_BYTES, TRANSCRIPT_MAX_FIRST_LINE_BYTES - offset);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      const newlineIdx = slice.indexOf(0x0a);
      if (newlineIdx >= 0) {
        chunks.push(Buffer.from(slice.subarray(0, newlineIdx)));
        foundNewline = true;
        break;
      }
      chunks.push(Buffer.from(slice));
      offset += bytesRead;
    }

    if (chunks.length === 0) return false;
    if (!foundNewline && offset >= TRANSCRIPT_MAX_FIRST_LINE_BYTES) return false;
    const firstLine = Buffer.concat(chunks).toString("utf8").trim();
    if (!firstLine) return false;
    const parsed = JSON.parse(firstLine);
    return parsed?.source === "SYSTEM" && parsed?.type === "SYSTEM_MESSAGE";
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function readTurnSnapshot(artifactDirectoryPath, repoRoot, conversationId) {
  const snapshotPath = getTurnSnapshotPath(artifactDirectoryPath);
  if (!snapshotPath || !fs.existsSync(snapshotPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.repoRoot !== repoRoot) return null;
    if (conversationId && parsed.conversationId && parsed.conversationId !== conversationId) return null;
    if (typeof parsed.startHead !== "string" || typeof parsed.startTreeHash !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function evaluateStopGuard(rootDir, opts = {}) {
  const classify = opts.complexityClassifier ?? classifyWorktreeComplexity;
  const verifyEvaluator = opts.verifyEvaluator ?? evaluateVerifyReceipt;
  const reviewEvaluator = opts.reviewEvaluator ?? evaluateAiReviewReceipt;

  const verifyRes = verifyEvaluator(rootDir);
  const currentState = verifyRes.currentState;
  const snapshot = opts.turnSnapshot ?? null;

  if (snapshot && currentState?.ok) {
    const curTree = currentState.worktreeTreeHash ?? currentState.worktreeFingerprint;
    if (currentState.commit === snapshot.startHead && curTree === snapshot.startTreeHash) {
      return { decision: "allow" };
    }
  }

  const committedThisTurn = Boolean(snapshot && currentState?.ok && currentState.commit !== snapshot.startHead);
  const baseCommit = committedThisTurn ? snapshot.startHead : null;
  const complexity = classify(rootDir, { baseCommit });
  if (!complexity.isComplex) {
    return { decision: "allow" };
  }

  const verifyOk = verifyRes.status === "valid_clean" || verifyRes.status === "valid_dirty_uncommitted";
  const reviewRes = baseCommit
    ? reviewEvaluator(rootDir, currentState, { baseRef: baseCommit })
    : reviewEvaluator(rootDir, currentState);
  const reviewOk = reviewRes.status === "pass" || reviewRes.status === "warn";

  if (verifyOk && reviewOk) {
    return { decision: "allow" };
  }

  const reviewCmd =
    committedThisTurn && currentState?.worktreeClean
      ? `npm run review:ai -- --base ${snapshot.startHead.slice(0, 12)}`
      : "npm run review:ai";

  const actions = [];
  if (!verifyOk) {
    actions.push(`1) 运行 \`npm run verify\`（verify=${verifyRes.status}）`);
  }
  if (reviewRes.status === "missing" || reviewRes.status === "stale") {
    const idx = actions.length + 1;
    actions.push(`${idx}) 运行 \`${reviewCmd}\`（review:ai=${reviewRes.status}）`);
  } else if (reviewRes.status === "block") {
    const idx = actions.length + 1;
    const blockers = reviewRes.receipt?.blockerCount ?? 1;
    actions.push(
      `${idx}) \`${reviewCmd}\` 报告了 ${blockers} 个 blocker，请修复后重跑 \`${reviewCmd}\`，或在回复中明确说明误报/延后处理理由`,
    );
  }

  const guardedNote =
    (complexity.guardedConfigFiles ?? 0) > 0 ? `, guardedConfigFiles=${complexity.guardedConfigFiles}` : "";
  const filesNote = complexity.sampleFiles.length > 0 ? `；涉及文件: ${complexity.sampleFiles.join(", ")}` : "";
  const reason = [
    `复杂代码改动收尾检查（prodCodeFiles=${complexity.prodCodeFiles}, prodCodeChurn=${complexity.prodCodeChurn}, touchedPackages=${complexity.touchedPackages}${guardedNote}${filesNote}）：`,
    ...actions,
  ].join(" ");

  return {
    decision: "continue",
    reason,
  };
}

export function handleStopHookPayload(payload, opts = {}) {
  if (!payload || typeof payload !== "object") {
    return { decision: "allow" };
  }
  if (payload.continuationActive === true) {
    return { decision: "allow" };
  }
  if (payload.fullyIdle === false) {
    return { decision: "allow" };
  }
  if (payload.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") {
    return { decision: "allow" };
  }
  if (isSubagentTranscript(payload.transcriptPath)) {
    return { decision: "allow" };
  }

  const repoRoot = resolveGitToplevel(resolveFallbackCwd(payload));
  if (!repoRoot) {
    return { decision: "allow" };
  }
  if (!fs.existsSync(path.join(repoRoot, "scripts/verify-receipt.mjs"))) {
    return { decision: "allow" };
  }

  const turnSnapshot = readTurnSnapshot(
    payload.artifactDirectoryPath,
    repoRoot,
    typeof payload.conversationId === "string" ? payload.conversationId : "",
  );

  return evaluateStopGuard(repoRoot, { ...opts, turnSnapshot });
}

async function readStdinText() {
  if (tty.isatty(0)) return "";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let decision = { decision: "allow" };
  try {
    const raw = (await readStdinText()).trim();
    if (raw.length > 0) {
      const payload = JSON.parse(raw);
      const result = handleStopHookPayload(payload);
      decision =
        result.decision === "continue"
          ? { decision: "continue", reason: String(result.reason ?? "Blocked by stop-complex-diff-guard") }
          : { decision: "allow" };
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[stop-complex-diff-guard] fail-closed error: ${detail}`);
    decision = {
      decision: "continue",
      reason: `stop-complex-diff-guard 解析或执行异常（fail-closed）: ${detail}`,
    };
  }
  process.stdout.write(`${JSON.stringify(decision)}\n`);
  process.exit(0);
}

if (isMainModule(import.meta.url)) {
  void main();
}

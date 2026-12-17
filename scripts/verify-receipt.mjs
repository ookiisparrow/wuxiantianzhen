#!/usr/bin/env node
/**
 * Anti-forgery local verification receipt helper for `npm run verify`,
 * `npm run project:status`, and `.githooks/pre-push`.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const RECEIPT_REL_PATH = ".local-dev/verify-receipt.json";
export const RECEIPT_SCHEMA_VERSION = 1;

export const REQUIRED_VERIFY_STEPS = Object.freeze([
  "guard:env",
  "check:version",
  "check:shared-browser",
  "audit:ratchet",
  "check:test-hygiene",
  "check:formal-drift",
  "lint",
  "typecheck",
  "check:indexes",
  "check:html-preview",
  "test",
]);

function gitExec(rootDir, args, opts = {}) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: rootDir,
    encoding: opts.buffer ? undefined : "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function tryGitText(rootDir, args) {
  try {
    return { ok: true, out: gitExec(rootDir, args).trim() };
  } catch (err) {
    const stderr = err && typeof err === "object" && "stderr" in err ? String(err.stderr ?? "") : String(err);
    return { ok: false, error: stderr.trim() || String(err) };
  }
}

export function formatCstIso(date = new Date()) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return `${shifted.toISOString().slice(0, 19).replace("T", " ")} +08:00`;
}

export function resolveCommitTreeHash(rootDir, commitRef) {
  const treeRes = tryGitText(rootDir, ["rev-parse", "--verify", `${commitRef}^{tree}`]);
  return treeRes.ok ? treeRes.out : null;
}

export function resolveCommitSha(rootDir, ref) {
  const res = tryGitText(rootDir, ["rev-parse", "--verify", `${ref}^{commit}`]);
  return res.ok ? res.out : null;
}

export function computeWorktreeState(rootDir = ROOT) {
  const headRes = tryGitText(rootDir, ["rev-parse", "--verify", "HEAD"]);
  if (!headRes.ok) {
    return { ok: false, error: `Unable to resolve git HEAD: ${headRes.error}` };
  }
  const commit = headRes.out;
  const treeHash = resolveCommitTreeHash(rootDir, commit);
  if (!treeHash) {
    return { ok: false, error: `Unable to resolve tree hash for ${commit}` };
  }
  const branchRes = tryGitText(rootDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRes.ok ? branchRes.out : "HEAD";

  let statusRaw;
  try {
    statusRaw = gitExec(rootDir, ["status", "--porcelain=v1", "-uall", "-z"]);
  } catch (err) {
    return { ok: false, error: `Unable to inspect git status: ${String(err)}` };
  }

  const entries = statusRaw.split("\0").filter((item) => item.length > 0);
  const worktreeClean = entries.length === 0;
  const hasher = crypto.createHash("sha256");
  hasher.update(`commit:${commit}\ntree:${treeHash}\n`);

  if (!worktreeClean) {
    const sortedEntries = [...entries].sort();
    hasher.update(`status:\n${sortedEntries.join("\n")}\n`);

    const diffHead = gitExec(rootDir, ["diff", "HEAD", "--binary"], { buffer: true });
    hasher.update("diff-head:\n");
    hasher.update(diffHead);

    const diffCached = gitExec(rootDir, ["diff", "--cached", "--binary"], { buffer: true });
    hasher.update("\ndiff-cached:\n");
    hasher.update(diffCached);

    const untrackedPaths = sortedEntries
      .filter((line) => line.startsWith("?? "))
      .map((line) => line.slice(3));

    for (const relPath of untrackedPaths) {
      const absPath = path.join(rootDir, relPath);
      hasher.update(`\nuntracked:${relPath}:`);
      if (!fs.existsSync(absPath)) {
        hasher.update("<missing>");
        continue;
      }
      const st = fs.lstatSync(absPath);
      if (st.isSymbolicLink()) {
        hasher.update(`symlink:${fs.readlinkSync(absPath)}`);
      } else if (st.isFile()) {
        hasher.update(fs.readFileSync(absPath));
      } else {
        hasher.update(`mode:${st.mode}`);
      }
    }
  }

  return {
    ok: true,
    commit,
    shortCommit: commit.slice(0, 7),
    treeHash,
    branch,
    worktreeClean,
    dirtyCount: entries.length,
    worktreeFingerprint: hasher.digest("hex"),
  };
}

export function computeReceiptDigest(receipt) {
  const canonicalSteps = Array.isArray(receipt.steps)
    ? receipt.steps.map((s) => ({
        name: String(s?.name ?? ""),
        ok: Boolean(s?.ok),
        durationMs: Number(s?.durationMs ?? 0),
      }))
    : [];
  const canonical = JSON.stringify({
    schemaVersion: receipt.schemaVersion,
    commit: receipt.commit,
    treeHash: receipt.treeHash,
    worktreeClean: Boolean(receipt.worktreeClean),
    worktreeFingerprint: receipt.worktreeFingerprint,
    finishedAt: receipt.finishedAt,
    durationMs: Number(receipt.durationMs ?? 0),
    steps: canonicalSteps,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export function getReceiptPath(rootDir = ROOT) {
  return path.join(rootDir, RECEIPT_REL_PATH);
}

export function writeVerifyReceipt(rootDir, { steps, startedAtMs, finishedAtMs = Date.now(), worktreeState = null }) {
  const state = worktreeState ?? computeWorktreeState(rootDir);
  if (!state.ok) {
    throw new Error(`Cannot write verify receipt: ${state.error}`);
  }
  const finishedDate = new Date(finishedAtMs);
  const receipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    commit: state.commit,
    shortCommit: state.shortCommit,
    treeHash: state.treeHash,
    branch: state.branch,
    worktreeClean: state.worktreeClean,
    worktreeFingerprint: state.worktreeFingerprint,
    finishedAt: finishedDate.toISOString(),
    finishedAtCst: formatCstIso(finishedDate),
    durationMs: Math.max(1, Math.round(finishedAtMs - startedAtMs)),
    nodeVersion: process.version,
    steps: steps.map((s) => ({
      name: s.name,
      ok: Boolean(s.ok),
      durationMs: Math.max(0, Math.round(s.durationMs)),
    })),
    digest: "",
  };
  receipt.digest = computeReceiptDigest(receipt);

  const absPath = getReceiptPath(rootDir);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, absPath);
  return receipt;
}

export function readVerifyReceipt(rootDir = ROOT) {
  const absPath = getReceiptPath(rootDir);
  if (!fs.existsSync(absPath)) {
    return { exists: false, receipt: null, error: null };
  }
  try {
    const raw = fs.readFileSync(absPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return { exists: true, receipt: null, error: "回执 JSON 不是对象" };
    }
    return { exists: true, receipt: parsed, error: null };
  } catch (err) {
    return { exists: true, receipt: null, error: `回执 JSON 解析失败: ${String(err)}` };
  }
}

export function clearStaleReceiptIfMatching(rootDir, currentState) {
  const { exists, receipt } = readVerifyReceipt(rootDir);
  if (!exists || !receipt || !currentState?.ok) return false;
  if (receipt.commit === currentState.commit && receipt.worktreeFingerprint === currentState.worktreeFingerprint) {
    fs.rmSync(getReceiptPath(rootDir), { force: true });
    return true;
  }
  return false;
}

export function evaluateVerifyReceipt(rootDir = ROOT, opts = {}) {
  const currentState = computeWorktreeState(rootDir);
  if (!currentState.ok) {
    return {
      okForStatus: false,
      okForPush: false,
      status: "git_error",
      reason: currentState.error,
      receipt: null,
      currentState,
    };
  }

  const targetCommit = opts.targetCommit ? resolveCommitSha(rootDir, opts.targetCommit) : currentState.commit;
  if (!targetCommit) {
    return {
      okForStatus: false,
      okForPush: false,
      status: "invalid_target",
      reason: `无法解析目标提交 ${String(opts.targetCommit)}`,
      receipt: null,
      currentState,
    };
  }
  const targetTreeHash = resolveCommitTreeHash(rootDir, targetCommit);

  const { exists, receipt, error } = readVerifyReceipt(rootDir);
  if (!exists) {
    return {
      okForStatus: false,
      okForPush: false,
      status: "missing",
      reason: `缺少本地回执 ${RECEIPT_REL_PATH}，尚未跑通 npm run verify`,
      receipt: null,
      currentState,
    };
  }
  if (error || !receipt) {
    return {
      okForStatus: false,
      okForPush: false,
      status: "corrupted",
      reason: error ?? "回执损坏",
      receipt: null,
      currentState,
    };
  }

  if (receipt.schemaVersion !== RECEIPT_SCHEMA_VERSION) {
    return {
      okForStatus: false,
      okForPush: false,
      status: "invalid_schema",
      reason: `回执版本不匹配（期望 ${RECEIPT_SCHEMA_VERSION}，实得 ${String(receipt.schemaVersion)}）`,
      receipt,
      currentState,
    };
  }

  const expectedDigest = computeReceiptDigest(receipt);
  if (typeof receipt.digest !== "string" || receipt.digest !== expectedDigest) {
    return {
      okForStatus: false,
      okForPush: false,
      status: "tampered_digest",
      reason: "回执摘要校验失败（文件可能被手工改写或截断）",
      receipt,
      currentState,
    };
  }

  const finishedMs = Date.parse(String(receipt.finishedAt ?? ""));
  if (!Number.isFinite(finishedMs) || finishedMs > Date.now() + 5 * 60 * 1000) {
    return {
      okForStatus: false,
      okForPush: false,
      status: "invalid_timestamp",
      reason: `回执时间戳异常（${String(receipt.finishedAt ?? "")}）`,
      receipt,
      currentState,
    };
  }

  const stepMap = new Map();
  if (Array.isArray(receipt.steps)) {
    for (const s of receipt.steps) {
      if (s && typeof s.name === "string") stepMap.set(s.name, Boolean(s.ok));
    }
  }
  const missingOrFailedSteps = REQUIRED_VERIFY_STEPS.filter((name) => stepMap.get(name) !== true);
  if (missingOrFailedSteps.length > 0) {
    return {
      okForStatus: false,
      okForPush: false,
      status: "incomplete_steps",
      reason: `回执缺少或未通过必跑门禁：${missingOrFailedSteps.join(", ")}`,
      receipt,
      currentState,
    };
  }

  if (receipt.commit !== targetCommit || receipt.treeHash !== targetTreeHash) {
    const recShort = typeof receipt.commit === "string" ? receipt.commit.slice(0, 7) : "unknown";
    return {
      okForStatus: false,
      okForPush: false,
      status: "commit_mismatch",
      reason: `回执属于提交 ${recShort}，与目标提交 ${targetCommit.slice(0, 7)} 不一致`,
      receipt,
      currentState,
    };
  }

  if (receipt.worktreeClean === true) {
    if (currentState.commit === targetCommit && !currentState.worktreeClean) {
      return {
        okForStatus: false,
        okForPush: true,
        status: "valid_commit_dirty_tree",
        reason: `提交 ${targetCommit.slice(0, 7)} 已全绿，但工作区当前有 ${currentState.dirtyCount} 处未提交改动未验`,
        receipt,
        currentState,
      };
    }
    return {
      okForStatus: true,
      okForPush: true,
      status: "valid_clean",
      reason: `提交 ${targetCommit.slice(0, 7)} 已全绿（11/11 门禁通过，干净工作区）`,
      receipt,
      currentState,
    };
  }

  if (currentState.commit === targetCommit && receipt.worktreeFingerprint === currentState.worktreeFingerprint) {
    return {
      okForStatus: false,
      okForPush: false,
      status: "valid_dirty_uncommitted",
      reason: `仅当前未提交工作区已全绿（提交 ${targetCommit.slice(0, 7)} + ${currentState.dirtyCount} 处本地改动）；提交后须重跑 npm run verify 才可推送`,
      receipt,
      currentState,
    };
  }

  return {
    okForStatus: false,
    okForPush: false,
    status: "stale_after_edit",
    reason: "上次 verify 后工作区内容已发生变化，回执已失效",
    receipt,
    currentState,
  };
}

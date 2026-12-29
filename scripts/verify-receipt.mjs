#!/usr/bin/env node
/**
 * Anti-forgery local verification receipt helper for `npm run verify`,
 * `.githooks/pre-commit`, and `.githooks/pre-push`.
 *
 * Uses Git's native tree hash (`git write-tree`) as the single source of truth
 * for both the verified working tree and staged/committed trees, so:
 * - `git add` without file edits never invalidates a valid verify receipt;
 * - `.githooks/pre-commit` verifies the exact staged tree being committed;
 * - `.githooks/pre-push` accepts any commit whose tree matches the verified tree.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const RECEIPT_REL_PATH = ".local-dev/verify-receipt.json";
export const RECEIPT_SCHEMA_VERSION = 2;

export const REQUIRED_VERIFY_STEPS = Object.freeze([
  "guard:env",
  "check:version",
  "check:shared-browser",
  "check:contract-compat",
  "audit:ratchet",
  "check:test-hygiene",
  "check:formal-drift",
  "lint",
  "typecheck",
  "check:indexes",
  "check:html-preview",
  "test",
  "test:blueprint",
  "audit:bypass-range",
]);

export function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  const argPath = path.resolve(process.argv[1]);
  const modPath = fileURLToPath(metaUrl);
  if (argPath === modPath) return true;
  try {
    return fs.realpathSync(argPath) === fs.realpathSync(modPath);
  } catch {
    return false;
  }
}

export function resolveGitToplevel(cwd) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

function gitExec(rootDir, args, opts = {}) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: rootDir,
    env: opts.env ?? process.env,
    encoding: opts.buffer ? undefined : "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function tryGitText(rootDir, args, opts = {}) {
  try {
    return { ok: true, out: gitExec(rootDir, args, opts).trim() };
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

/**
 * Computes the exact Git tree hash of the entire working tree (tracked edits,
 * deletions, untracked non-ignored files, symlink targets, and executable bits)
 * using an isolated temporary index so the real `.git/index` is never touched.
 */
export function computeWorktreeTreeHash(rootDir = ROOT) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-tree-"));
  const tmpIndex = path.join(tmpDir, "index");
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  try {
    const hasHead = resolveCommitSha(rootDir, "HEAD") !== null;
    if (hasHead) {
      const readRes = tryGitText(rootDir, ["read-tree", "HEAD"], { env });
      if (!readRes.ok) {
        return { ok: false, treeHash: null, error: `Unable to read HEAD tree: ${readRes.error}` };
      }
    }
    const addRes = tryGitText(rootDir, ["add", "-A"], { env });
    if (!addRes.ok) {
      return { ok: false, treeHash: null, error: `Unable to snapshot working tree: ${addRes.error}` };
    }
    const writeRes = tryGitText(rootDir, ["write-tree"], { env });
    if (!writeRes.ok || !writeRes.out) {
      return { ok: false, treeHash: null, error: `Unable to compute working tree hash: ${writeRes.error}` };
    }
    return { ok: true, treeHash: writeRes.out, error: null };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Computes the exact Git tree hash of the currently staged index.
 * Inherits `process.env.GIT_INDEX_FILE` so git pre-commit hooks invoked by
 * `git commit -a` or `git commit <paths>` inspect the exact tree being committed.
 */
export function computeStagedTreeHash(rootDir = ROOT) {
  const writeRes = tryGitText(rootDir, ["write-tree"]);
  if (!writeRes.ok || !writeRes.out) {
    return { ok: false, treeHash: null, error: `Unable to compute staged tree hash: ${writeRes.error}` };
  }
  return { ok: true, treeHash: writeRes.out, error: null };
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

  let worktreeTreeHash = treeHash;
  if (!worktreeClean) {
    const snap = computeWorktreeTreeHash(rootDir);
    if (!snap.ok || !snap.treeHash) {
      return { ok: false, error: snap.error ?? "Unable to compute working tree hash" };
    }
    worktreeTreeHash = snap.treeHash;
  }

  return {
    ok: true,
    commit,
    shortCommit: commit.slice(0, 7),
    treeHash,
    branch,
    worktreeClean,
    dirtyCount: entries.length,
    worktreeTreeHash,
    worktreeFingerprint: worktreeTreeHash,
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
    verifiedTreeHash: receipt.verifiedTreeHash,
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
  const verifiedTreeHash = state.worktreeTreeHash ?? state.worktreeFingerprint;
  const receipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    commit: state.commit,
    shortCommit: state.shortCommit,
    treeHash: state.treeHash,
    verifiedTreeHash,
    branch: state.branch,
    worktreeClean: state.worktreeClean,
    worktreeFingerprint: verifiedTreeHash,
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

export function validateVerifyReceiptIntegrity(rootDir = ROOT) {
  const { exists, receipt, error } = readVerifyReceipt(rootDir);
  if (!exists) {
    return {
      ok: false,
      status: "missing",
      reason: `缺少本地回执 ${RECEIPT_REL_PATH}，尚未跑通 npm run verify`,
      receipt: null,
    };
  }
  if (error || !receipt) {
    return {
      ok: false,
      status: "corrupted",
      reason: error ?? "回执损坏",
      receipt: null,
    };
  }

  if (receipt.schemaVersion !== RECEIPT_SCHEMA_VERSION) {
    return {
      ok: false,
      status: "invalid_schema",
      reason: `回执版本不匹配（期望 ${RECEIPT_SCHEMA_VERSION}，实得 ${String(receipt.schemaVersion)}）`,
      receipt,
    };
  }

  if (typeof receipt.verifiedTreeHash !== "string" || !/^[0-9a-f]{40,64}$/.test(receipt.verifiedTreeHash)) {
    return {
      ok: false,
      status: "corrupted",
      reason: "回执缺少合法的 verifiedTreeHash",
      receipt,
    };
  }

  const expectedDigest = computeReceiptDigest(receipt);
  if (typeof receipt.digest !== "string" || receipt.digest !== expectedDigest) {
    return {
      ok: false,
      status: "tampered_digest",
      reason: "回执摘要校验失败（文件可能被手工改写或截断）",
      receipt,
    };
  }

  const finishedMs = Date.parse(String(receipt.finishedAt ?? ""));
  if (!Number.isFinite(finishedMs) || finishedMs > Date.now() + 5 * 60 * 1000) {
    return {
      ok: false,
      status: "invalid_timestamp",
      reason: `回执时间戳异常（${String(receipt.finishedAt ?? "")}）`,
      receipt,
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
      ok: false,
      status: "incomplete_steps",
      reason: `回执缺少或未通过必跑门禁：${missingOrFailedSteps.join(", ")}`,
      receipt,
    };
  }

  return { ok: true, status: "valid_receipt", reason: "", receipt };
}

export function clearStaleReceiptIfMatching(rootDir, currentState) {
  const { exists, receipt } = readVerifyReceipt(rootDir);
  if (!exists || !receipt || !currentState?.ok) return false;
  const curTree = currentState.worktreeTreeHash ?? currentState.worktreeFingerprint;
  const recTree = receipt.verifiedTreeHash ?? receipt.worktreeFingerprint;
  if (recTree && curTree && recTree === curTree) {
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

  const integrity = validateVerifyReceiptIntegrity(rootDir);
  if (!integrity.ok || !integrity.receipt) {
    return {
      okForStatus: false,
      okForPush: false,
      status: integrity.status,
      reason: integrity.reason,
      receipt: integrity.receipt,
      currentState,
    };
  }
  const receipt = integrity.receipt;

  if (targetTreeHash && receipt.verifiedTreeHash === targetTreeHash) {
    if (currentState.commit === targetCommit && !currentState.worktreeClean && currentState.worktreeTreeHash !== targetTreeHash) {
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
      reason: `提交 ${targetCommit.slice(0, 7)} 代码树已全绿（${REQUIRED_VERIFY_STEPS.length}/${REQUIRED_VERIFY_STEPS.length} 门禁通过）`,
      receipt,
      currentState,
    };
  }

  if (currentState.commit === targetCommit && receipt.verifiedTreeHash === currentState.worktreeTreeHash) {
    return {
      okForStatus: false,
      okForPush: false,
      status: "valid_dirty_uncommitted",
      reason: `当前未提交工作区已全绿（基于 ${targetCommit.slice(0, 7)}，含 ${currentState.dirtyCount} 处本地改动）；直接完整提交后即可推送`,
      receipt,
      currentState,
    };
  }

  if (currentState.commit === targetCommit && receipt.commit === targetCommit) {
    return {
      okForStatus: false,
      okForPush: false,
      status: "stale_after_edit",
      reason: "上次 verify 后工作区内容已发生变化，回执已失效",
      receipt,
      currentState,
    };
  }

  const recShort = typeof receipt.commit === "string" ? receipt.commit.slice(0, 7) : "unknown";
  return {
    okForStatus: false,
    okForPush: false,
    status: "commit_mismatch",
    reason: `回执代码树（基于提交 ${recShort}）与目标提交 ${targetCommit.slice(0, 7)} 不一致`,
    receipt,
    currentState,
  };
}

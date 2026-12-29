#!/usr/bin/env node
/**
 * Single entrypoint for `npm run verify`.
 * Runs all 12 repository gates in strict order and writes an anti-forgery local
 * receipt to `.local-dev/verify-receipt.json` ONLY when every gate passes and
 * the worktree did not mutate mid-run.
 */
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  RECEIPT_REL_PATH,
  REQUIRED_VERIFY_STEPS,
  ROOT,
  clearStaleReceiptIfMatching,
  computeWorktreeState,
  isMainModule,
  writeVerifyReceipt,
} from "./verify-receipt.mjs";

const VERIFY_LOCK_FILENAME = "wxtz-full-verify.lock";
const VERIFY_LOCK_WAIT_MS = 2_000;
const VERIFY_LOCK_MAX_WAIT_MS = 35 * 60 * 1_000;
const VERIFY_LOCK_CORRUPT_GRACE_MS = 5_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export class CrossWorktreeLockTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = "CrossWorktreeLockTimeoutError";
    this.code = "LOCK_TIMEOUT";
  }
}

function sleepSyncMs(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

export function resolveGitCommonLockPath(rootDir, lockFilename = VERIFY_LOCK_FILENAME) {
  try {
    const raw = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (!raw) return null;
    const absCommon = path.isAbsolute(raw) ? raw : path.resolve(rootDir, raw);
    if (!fs.existsSync(absCommon)) return null;
    return path.join(absCommon, lockFilename);
  } catch {
    return null;
  }
}

function resolveCommonLockPath(rootDir) {
  return resolveGitCommonLockPath(rootDir, VERIFY_LOCK_FILENAME);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && typeof err === "object" && "code" in err && err.code === "EPERM";
  }
}

function parseLockPayload(raw) {
  try {
    const parsed = JSON.parse(raw);
    const pid = Number(parsed?.pid);
    const nonce = typeof parsed?.nonce === "string" ? parsed.nonce : null;
    return Number.isInteger(pid) && pid > 0
      ? { valid: true, pid, nonce }
      : { valid: false, pid: null, nonce: null };
  } catch {
    return { valid: false, pid: null, nonce: null };
  }
}

export function withCrossWorktreeLock(lockPath, fn, opts = {}) {
  if (!lockPath) return fn();
  const maxWaitMs = Number(opts.maxWaitMs ?? VERIFY_LOCK_MAX_WAIT_MS);
  const pollMs = Number(opts.pollMs ?? VERIFY_LOCK_WAIT_MS);
  const corruptGraceMs = Number(opts.corruptGraceMs ?? VERIFY_LOCK_CORRUPT_GRACE_MS);
  const isPidAliveFn = opts.isPidAlive ?? isPidAlive;
  const label = opts.label ?? path.basename(lockPath);
  const startedAt = Date.now();
  const lockNonce = crypto.randomBytes(8).toString("hex");
  const lockPayload = JSON.stringify({ pid: process.pid, nonce: lockNonce, startedAtMs: startedAt, cwd: process.cwd() });
  const tmpLockPath = `${lockPath}.tmp-${process.pid}-${startedAt}-${lockNonce}`;
  let acquired = false;
  let loggedWait = false;

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(tmpLockPath, lockPayload, { encoding: "utf8", flag: "wx" });
  try {
    while (!acquired) {
      try {
        fs.linkSync(tmpLockPath, lockPath);
        acquired = true;
        break;
      } catch (err) {
        if (!(err && typeof err === "object" && "code" in err && err.code === "EEXIST")) {
          throw err;
        }
        let holderInfo = { valid: false, pid: null, nonce: null };
        let lockAgeMs = 0;
        let statFound = false;
        try {
          const st = fs.statSync(lockPath);
          statFound = true;
          lockAgeMs = Math.max(0, Date.now() - st.mtimeMs);
          holderInfo = parseLockPayload(fs.readFileSync(lockPath, "utf8"));
        } catch {
          if (!fs.existsSync(lockPath)) continue;
        }
        const isDeadHolder = holderInfo.valid && !isPidAliveFn(holderInfo.pid);
        const isStaleCorrupt = statFound && !holderInfo.valid && lockAgeMs >= corruptGraceMs;
        if (isDeadHolder || isStaleCorrupt) {
          const reapPath = `${lockPath}.reap-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
          try {
            fs.renameSync(lockPath, reapPath);
          } catch {
            continue;
          }
          try {
            const recheckStat = fs.statSync(reapPath);
            const recheckAgeMs = Math.max(0, Date.now() - recheckStat.mtimeMs);
            const rechecked = parseLockPayload(fs.readFileSync(reapPath, "utf8"));
            const stillReapable = (rechecked.valid && !isPidAliveFn(rechecked.pid))
              || (!rechecked.valid && recheckAgeMs >= corruptGraceMs);
            if (!stillReapable) {
              try {
                fs.linkSync(reapPath, lockPath);
              } catch {
                // Another holder already acquired lockPath; do not clobber it.
              }
            }
          } catch {
            // Best-effort cleanup of reaped file below.
          } finally {
            try { fs.unlinkSync(reapPath); } catch {}
          }
          continue;
        }
        if (Date.now() - startedAt >= maxWaitMs) {
          throw new CrossWorktreeLockTimeoutError(
            `Timed out waiting for cross-worktree lock ${label} after ${Math.round(maxWaitMs / 1000)}s`,
          );
        }
        if (!loggedWait) {
          console.log(`[${label}] Waiting for active holder (pid=${holderInfo.pid ?? "unknown"}) to finish...`);
          loggedWait = true;
        }
        sleepSyncMs(pollMs);
      }
    }
  } finally {
    try { fs.unlinkSync(tmpLockPath); } catch {}
  }

  try {
    return fn();
  } finally {
    try {
      const parsed = parseLockPayload(fs.readFileSync(lockPath, "utf8"));
      if (parsed.valid && parsed.pid === process.pid && parsed.nonce === lockNonce) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Lock missing or replaced externally
    }
  }
}

function resolveNpmBinary() {
  const binDir = path.dirname(process.execPath);
  const candidate = path.join(binDir, process.platform === "win32" ? "npm.cmd" : "npm");
  if (fs.existsSync(candidate)) return candidate;
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function buildChildEnv() {
  const binDir = path.dirname(process.execPath);
  const currentPath = process.env.PATH ?? "";
  const sep = path.delimiter;
  const parts = currentPath.split(sep).filter(Boolean);
  const nextPath = parts[0] === binDir ? currentPath : [binDir, ...parts].join(sep);
  return { ...process.env, PATH: nextPath };
}

export function runAllVerifyGates(rootDir = ROOT, opts = {}) {
  const lockPath = opts.skipLock ? null : (opts.lockPath ?? resolveCommonLockPath(rootDir));
  try {
    return withCrossWorktreeLock(lockPath, () => {
      const startedAtMs = Date.now();
      const preState = computeWorktreeState(rootDir);
      if (!preState.ok) {
        console.error(`[verify] FAILED — ${preState.error}`);
        return { ok: false, exitCode: 1, steps: [], receipt: null };
      }

      const npmBin = resolveNpmBinary();
      const childEnv = buildChildEnv();
      const steps = [];

      for (let i = 0; i < REQUIRED_VERIFY_STEPS.length; i += 1) {
        const stepName = REQUIRED_VERIFY_STEPS[i];
        const stepStart = Date.now();
        console.log(`\n[verify] (${i + 1}/${REQUIRED_VERIFY_STEPS.length}) npm run ${stepName}`);
        const res = spawnSync(npmBin, ["run", stepName], {
          cwd: rootDir,
          env: childEnv,
          stdio: "inherit",
        });
        const durationMs = Date.now() - stepStart;
        const exitCode = res.status ?? 1;
        steps.push({ name: stepName, ok: exitCode === 0, durationMs });
        if (exitCode !== 0) {
          clearStaleReceiptIfMatching(rootDir, preState);
          console.error(`\n[verify] FAILED at step "${stepName}" (exit ${exitCode}) — 未写入通过回执。`);
          return { ok: false, exitCode, steps, receipt: null };
        }
      }

      const postState = computeWorktreeState(rootDir);
      if (!postState.ok) {
        console.error(`[verify] FAILED — 跑完门禁后无法读取工作区状态：${postState.error}`);
        return { ok: false, exitCode: 1, steps, receipt: null };
      }
      if (postState.commit !== preState.commit || postState.worktreeFingerprint !== preState.worktreeFingerprint) {
        console.error(
          "[verify] FAILED — 门禁运行期间检测到提交或工作区内容发生变化，拒绝写入回执；请保持文件稳定后重跑 npm run verify。",
        );
        return { ok: false, exitCode: 1, steps, receipt: null };
      }

      const finishedAtMs = Date.now();
      const receipt = writeVerifyReceipt(rootDir, {
        steps,
        startedAtMs,
        finishedAtMs,
        worktreeState: postState,
      });
      const totalSec = ((finishedAtMs - startedAtMs) / 1000).toFixed(1);
      const cleanLabel = receipt.worktreeClean ? "干净工作区" : `含 ${postState.dirtyCount} 处未提交改动`;
      console.log(
        `\n[verify] ALL ${steps.length}/${REQUIRED_VERIFY_STEPS.length} GATES PASSED in ${totalSec}s`
          + `\n[verify] 回执已写入 ${RECEIPT_REL_PATH}（commit=${receipt.shortCommit}，${cleanLabel}，时间=${receipt.finishedAtCst}）`,
      );
      return { ok: true, exitCode: 0, steps, receipt };
    }, { label: "verify-lock", ...(opts.lockOpts ?? {}) });
  } catch (err) {
    if (err instanceof CrossWorktreeLockTimeoutError || (err && typeof err === "object" && "code" in err && err.code === "LOCK_TIMEOUT")) {
      console.error(`[verify] FAILED — ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, exitCode: 1, steps: [], receipt: null };
    }
    throw err;
  }
}

if (isMainModule(import.meta.url)) {
  const result = runAllVerifyGates(ROOT);
  process.exit(result.exitCode);
}

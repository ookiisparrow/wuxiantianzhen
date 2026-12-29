#!/usr/bin/env node
/**
 * Single entrypoint for `npm run verify`.
 * Runs all 14 repository gates in strict order and writes an anti-forgery local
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
const REAP_LOCK_SUFFIX = ".reap.lock";
const REAP_LOCK_CORRUPT_GRACE_MS = 2_000;
const REAP_LOCK_DEFAULT_WAIT_MS = 2_000;
const REAP_LOCK_DEFAULT_POLL_MS = 10;
const REAP_LOCK_MAX_FAST_RETRIES = 8;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const ACTIVE_REAP_LOCKS = new Set();
const OPEN_LOCK_FLAGS = fs.constants.O_RDONLY
  | (fs.constants.O_NOFOLLOW ?? 0)
  | (fs.constants.O_NONBLOCK ?? 0);

export class CrossWorktreeLockTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = "CrossWorktreeLockTimeoutError";
    this.code = "LOCK_TIMEOUT";
  }
}

function isErrnoCode(err, code) {
  return Boolean(err && typeof err === "object" && "code" in err && err.code === code);
}

function finiteOrDefault(value, fallback, min = 0) {
  if (value === null || value === undefined || value === "") return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(min, num) : fallback;
}

function sleepSyncMs(ms) {
  if (Number.isFinite(ms) && ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, Math.trunc(ms));
}

function warnIfNotEnoent(err, context, warnFn) {
  if (!isErrnoCode(err, "ENOENT")) {
    warnFn(`${context}: ${err instanceof Error ? err.message : String(err)}`);
  }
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

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return isErrnoCode(err, "EPERM");
  }
}

function parseLockPayload(raw) {
  try {
    const parsed = JSON.parse(raw);
    const pid = parsed && typeof parsed === "object" ? parsed.pid : undefined;
    const nonce = parsed && typeof parsed === "object" && typeof parsed.nonce === "string" ? parsed.nonce : null;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0
      ? { valid: true, pid, nonce }
      : { valid: false, pid: null, nonce: null };
  } catch {
    return { valid: false, pid: null, nonce: null };
  }
}

function inspectLockTarget(targetPath, warnFn, label) {
  if (!fs.constants.O_NOFOLLOW) {
    try {
      const lst = fs.lstatSync(targetPath);
      if (lst.isSymbolicLink()) return { exists: true, stat: lst, isSymlink: true, raw: "", inspectError: null };
      if (!lst.isFile()) return { exists: true, stat: lst, isSymlink: false, raw: "", inspectError: null };
    } catch (err) {
      if (isErrnoCode(err, "ENOENT")) return { exists: false, stat: null, isSymlink: false, raw: "", inspectError: null };
      warnFn(`[${label}] inspect lock ${targetPath} failed: ${err instanceof Error ? err.message : String(err)}`);
      return { exists: true, stat: null, isSymlink: false, raw: "", inspectError: err };
    }
  }
  let fd = null;
  try {
    fd = fs.openSync(targetPath, OPEN_LOCK_FLAGS);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { exists: true, stat, isSymlink: false, raw: "", inspectError: null };
    }
    const raw = fs.readFileSync(fd, "utf8");
    return { exists: true, stat, isSymlink: false, raw, inspectError: null };
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) return { exists: false, stat: null, isSymlink: false, raw: "", inspectError: null };
    if (isErrnoCode(err, "ELOOP")) return { exists: true, stat: null, isSymlink: true, raw: "", inspectError: null };
    if (isErrnoCode(err, "EISDIR")) return { exists: true, stat: null, isSymlink: false, raw: "", inspectError: null };
    warnFn(`[${label}] inspect lock ${targetPath} failed: ${err instanceof Error ? err.message : String(err)}`);
    return { exists: true, stat: null, isSymlink: false, raw: "", inspectError: err };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function evaluateLockDecision(inspected, evaluate) {
  if (inspected.isSymlink) return { reapable: true };
  if (!inspected.stat || !inspected.stat.isFile()) return { reapable: false, holderPid: null };
  return evaluate(inspected.stat, inspected.raw);
}

function unlinkOwnedLockFile(lockPath, myStat, matchesOwner, warnFn, label) {
  const inspected = inspectLockTarget(lockPath, warnFn, label);
  if (!inspected.exists || inspected.isSymlink) return;
  if (inspected.inspectError) throw inspected.inspectError;
  if (!inspected.stat || !inspected.stat.isFile()) return;
  if (inspected.stat.dev === myStat.dev && inspected.stat.ino === myStat.ino && matchesOwner(inspected.raw)) {
    fs.unlinkSync(lockPath);
  }
}

function createIdempotentLockRelease(lockPath, myStat, matchesOwner, warnFn, label, opts = {}) {
  const useReapMutex = opts.useReapMutex === true;
  const onReleased = opts.onReleased;
  let released = false;
  return () => {
    if (released) return;
    if (useReapMutex) {
      const reapLock = acquireReapMutex(lockPath, {
        maxReapWaitMs: REAP_LOCK_DEFAULT_WAIT_MS,
        reapPollMs: REAP_LOCK_DEFAULT_POLL_MS,
        reapCorruptGraceMs: REAP_LOCK_CORRUPT_GRACE_MS,
        label,
        warnFn,
      });
      if (!reapLock.acquired) {
        warnFn(`[${label}] release lock ${lockPath} deferred: reap mutex busy`);
        return;
      }
      try {
        try {
          unlinkOwnedLockFile(lockPath, myStat, matchesOwner, warnFn, label);
          released = true;
        } catch (err) {
          warnIfNotEnoent(err, `[${label}] release lock ${lockPath} failed`, warnFn);
        }
      } finally {
        reapLock.release();
      }
      return;
    }
    released = true;
    try {
      unlinkOwnedLockFile(lockPath, myStat, matchesOwner, warnFn, label);
    } catch (err) {
      warnIfNotEnoent(err, `[${label}] release lock ${lockPath} failed`, warnFn);
    } finally {
      if (onReleased) onReleased();
    }
  };
}

function reapIfStillStale(targetPath, evaluate, warnFn, label) {
  const reapPath = `${targetPath}.reap-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(targetPath, reapPath);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) return { reaped: true, holderPid: null };
    warnFn(`[${label}] move stale lock ${targetPath} to ${reapPath} failed: ${err instanceof Error ? err.message : String(err)}`);
    return { reaped: false, holderPid: null };
  }
  let shouldUnlinkReap = false;
  try {
    const inspected = inspectLockTarget(reapPath, warnFn, label);
    if (!inspected.exists) return { reaped: true, holderPid: null };
    if (inspected.inspectError || (!inspected.isSymlink && !inspected.stat)) {
      warnFn(`[${label}] could not verify reaped lock ${reapPath}; preserving file for diagnostics`);
      return { reaped: false, holderPid: null, preservedReapPath: reapPath };
    }
    const decision = evaluateLockDecision(inspected, evaluate);
    if (decision.reapable) {
      shouldUnlinkReap = true;
      return { reaped: true, holderPid: null };
    }
    if (!inspected.stat || !inspected.stat.isFile()) {
      if (!fs.existsSync(targetPath)) {
        try {
          fs.renameSync(reapPath, targetPath);
          warnFn(`[${label}] restored displaced non-file lock ${targetPath}`);
          return { reaped: false, holderPid: decision.holderPid ?? null };
        } catch (restoreErr) {
          warnFn(
            `[${label}] failed to restore non-file lock ${targetPath}; preserving ${reapPath}: ${
              restoreErr instanceof Error ? restoreErr.message : String(restoreErr)
            }`,
          );
          return { reaped: false, holderPid: decision.holderPid ?? null, preservedReapPath: reapPath };
        }
      }
      warnFn(`[${label}] reaped non-file lock ${targetPath}; preserving ${reapPath} for diagnostics`);
      return { reaped: false, holderPid: decision.holderPid ?? null, preservedReapPath: reapPath };
    }
    try {
      fs.linkSync(reapPath, targetPath);
      shouldUnlinkReap = true;
      return { reaped: false, holderPid: decision.holderPid ?? null };
    } catch (restoreErr) {
      warnFn(
        `[${label}] failed to restore live lock ${targetPath}; preserving ${reapPath}: ${
          restoreErr instanceof Error ? restoreErr.message : String(restoreErr)
        }`,
      );
      return { reaped: false, holderPid: decision.holderPid ?? null, preservedReapPath: reapPath };
    }
  } catch (err) {
    warnFn(`[${label}] error rechecking reaped lock ${reapPath}; preserving file: ${err instanceof Error ? err.message : String(err)}`);
    return { reaped: false, holderPid: null, preservedReapPath: reapPath };
  } finally {
    if (shouldUnlinkReap) {
      try {
        fs.unlinkSync(reapPath);
      } catch (err) {
        warnIfNotEnoent(err, `[${label}] remove reaped lock ${reapPath} failed`, warnFn);
      }
    }
  }
}

function acquireReapMutex(lockPath, opts) {
  const reapLockPath = `${lockPath}${REAP_LOCK_SUFFIX}`;
  const resolvedReapKey = path.resolve(reapLockPath);
  if (ACTIVE_REAP_LOCKS.has(resolvedReapKey)) return { acquired: false };
  const warnFn = opts.warnFn;
  const label = `${opts.label}:reap-mutex`;
  const maxWaitMs = finiteOrDefault(opts.maxReapWaitMs, REAP_LOCK_DEFAULT_WAIT_MS, 0);
  const pollMs = finiteOrDefault(opts.reapPollMs, REAP_LOCK_DEFAULT_POLL_MS, 1);
  const corruptGraceMs = finiteOrDefault(opts.reapCorruptGraceMs, REAP_LOCK_CORRUPT_GRACE_MS, 0);
  const startedAt = Date.now();
  const deadlineMs = startedAt + maxWaitMs;
  const nonce = crypto.randomBytes(8).toString("hex");
  const payload = JSON.stringify({ pid: process.pid, nonce, startedAtMs: startedAt });
  const tmpReapPath = `${reapLockPath}.tmp-${process.pid}-${startedAt}-${nonce}`;
  const evaluateReapLock = (st, raw) => {
    const parsed = parseLockPayload(raw);
    if (parsed.valid && !isPidAlive(parsed.pid)) return { reapable: true };
    if (!parsed.valid && Math.max(0, Date.now() - st.mtimeMs) >= corruptGraceMs) return { reapable: true };
    return { reapable: false, holderPid: parsed.pid };
  };
  const matchesOwner = (raw) => {
    const parsed = parseLockPayload(raw);
    return parsed.valid && parsed.pid === process.pid && parsed.nonce === nonce;
  };

  fs.writeFileSync(tmpReapPath, payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    const myStat = fs.statSync(tmpReapPath);
    let lastPreserved;
    let fastRetries = 0;
    for (;;) {
      try {
        fs.linkSync(tmpReapPath, reapLockPath);
        ACTIVE_REAP_LOCKS.add(resolvedReapKey);
        return {
          acquired: true,
          release: createIdempotentLockRelease(reapLockPath, myStat, matchesOwner, warnFn, label, {
            useReapMutex: false,
            onReleased: () => ACTIVE_REAP_LOCKS.delete(resolvedReapKey),
          }),
        };
      } catch (err) {
        if (!isErrnoCode(err, "EEXIST")) throw err;
      }
      const inspected = inspectLockTarget(reapLockPath, warnFn, label);
      if (!inspected.exists) {
        const allowFast = fastRetries < (maxWaitMs === 0 ? 1 : REAP_LOCK_MAX_FAST_RETRIES);
        if (allowFast && (Date.now() < deadlineMs || fastRetries === 0)) {
          fastRetries += 1;
          continue;
        }
      } else if (!inspected.inspectError && (inspected.isSymlink || inspected.stat)) {
        const decision = evaluateLockDecision(inspected, evaluateReapLock);
        if (decision.reapable) {
          const reapRes = reapIfStillStale(reapLockPath, evaluateReapLock, warnFn, label);
          if (reapRes.reaped) {
            const allowFast = fastRetries < (maxWaitMs === 0 ? 1 : REAP_LOCK_MAX_FAST_RETRIES);
            if (allowFast && (Date.now() < deadlineMs || fastRetries === 0)) {
              fastRetries += 1;
              continue;
            }
          } else if (reapRes.preservedReapPath) {
            lastPreserved = reapRes.preservedReapPath;
          }
        }
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        return lastPreserved
          ? { acquired: false, preservedReapPath: lastPreserved }
          : { acquired: false };
      }
      sleepSyncMs(Math.max(1, Math.min(pollMs, remainingMs)));
    }
  } finally {
    try {
      fs.unlinkSync(tmpReapPath);
    } catch (err) {
      warnIfNotEnoent(err, `[${label}] remove temp reap lock ${tmpReapPath} failed`, warnFn);
    }
  }
}

export function tryAcquireFileLockWithReap(lockPath, opts) {
  const warnFn = opts.warn ?? ((msg) => console.warn(msg));
  const label = opts.label ?? path.basename(lockPath);
  const maxAttempts = finiteOrDefault(opts.maxAttempts, 3, 1);
  const nonce = crypto.randomBytes(6).toString("hex");
  const tmpLockPath = `${lockPath}.tmp-${process.pid}-${Date.now()}-${nonce}`;

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(tmpLockPath, opts.payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    const myStat = fs.statSync(tmpLockPath);
    const reapLock = acquireReapMutex(lockPath, {
      maxReapWaitMs: opts.maxReapWaitMs,
      reapPollMs: opts.reapPollMs,
      reapCorruptGraceMs: opts.reapCorruptGraceMs,
      label,
      warnFn,
    });
    if (!reapLock.acquired) {
      return {
        acquired: false,
        lockPath,
        holderPid: 0,
        reason: "reap_busy",
        ...(reapLock.preservedReapPath ? { preservedReapPath: reapLock.preservedReapPath } : {}),
      };
    }
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          fs.linkSync(tmpLockPath, lockPath);
          return {
            acquired: true,
            lockPath,
            release: createIdempotentLockRelease(lockPath, myStat, opts.matchesOwner, warnFn, label, {
              useReapMutex: true,
            }),
          };
        } catch (err) {
          if (!isErrnoCode(err, "EEXIST")) throw err;
        }
        const inspected = inspectLockTarget(lockPath, warnFn, label);
        if (!inspected.exists) continue;
        if (inspected.inspectError || (!inspected.isSymlink && !inspected.stat)) {
          return { acquired: false, lockPath, holderPid: 0, reason: "held" };
        }
        const decision = evaluateLockDecision(inspected, opts.evaluateLock);
        if (!decision.reapable) {
          return { acquired: false, lockPath, holderPid: decision.holderPid ?? 0, reason: "held" };
        }
        const reapRes = reapIfStillStale(lockPath, opts.evaluateLock, warnFn, label);
        if (reapRes.reaped) continue;
        return {
          acquired: false,
          lockPath,
          holderPid: reapRes.holderPid ?? 0,
          reason: "held",
          ...(reapRes.preservedReapPath ? { preservedReapPath: reapRes.preservedReapPath } : {}),
        };
      }
      return { acquired: false, lockPath, holderPid: 0, reason: "contended" };
    } finally {
      reapLock.release();
    }
  } finally {
    try {
      fs.unlinkSync(tmpLockPath);
    } catch (err) {
      warnIfNotEnoent(err, `[${label}] remove temp lock ${tmpLockPath} failed`, warnFn);
    }
  }
}

export function withCrossWorktreeLock(lockPath, fn, opts = {}) {
  if (!lockPath) return fn();
  const maxWaitMs = finiteOrDefault(opts.maxWaitMs, VERIFY_LOCK_MAX_WAIT_MS, 0);
  const pollMs = finiteOrDefault(opts.pollMs, VERIFY_LOCK_WAIT_MS, 1);
  const corruptGraceMs = finiteOrDefault(opts.corruptGraceMs, VERIFY_LOCK_CORRUPT_GRACE_MS, 0);
  const isPidAliveFn = opts.isPidAlive ?? isPidAlive;
  const label = opts.label ?? path.basename(lockPath);
  const startedAt = Date.now();
  const lockNonce = crypto.randomBytes(8).toString("hex");
  const lockPayload = JSON.stringify({ pid: process.pid, nonce: lockNonce, startedAtMs: startedAt, cwd: process.cwd() });
  const evaluateLock = (st, raw) => {
    const holderInfo = parseLockPayload(raw);
    const lockAgeMs = Math.max(0, Date.now() - st.mtimeMs);
    const isDeadHolder = holderInfo.valid && !isPidAliveFn(holderInfo.pid);
    const isStaleCorrupt = !holderInfo.valid && lockAgeMs >= corruptGraceMs;
    return isDeadHolder || isStaleCorrupt
      ? { reapable: true }
      : { reapable: false, holderPid: holderInfo.pid };
  };
  const matchesOwner = (raw) => {
    const parsed = parseLockPayload(raw);
    return parsed.valid && parsed.pid === process.pid && parsed.nonce === lockNonce;
  };
  let releaseLock = null;
  let loggedWait = false;

  while (!releaseLock) {
    const remainingMs = Math.max(0, maxWaitMs - (Date.now() - startedAt));
    const res = tryAcquireFileLockWithReap(lockPath, {
      payload: lockPayload,
      evaluateLock,
      matchesOwner,
      maxReapWaitMs: Math.min(remainingMs, pollMs),
      reapPollMs: Math.max(1, Math.min(pollMs, 50)),
      reapCorruptGraceMs: finiteOrDefault(opts.reapCorruptGraceMs, REAP_LOCK_CORRUPT_GRACE_MS, 0),
      label,
      warn: opts.warn,
    });
    if (res.acquired) {
      releaseLock = res.release;
      break;
    }
    const afterRemainingMs = maxWaitMs - (Date.now() - startedAt);
    if (afterRemainingMs <= 0) {
      throw new CrossWorktreeLockTimeoutError(
        `Timed out waiting for cross-worktree lock ${label} after ${Math.round(maxWaitMs / 1000)}s`,
      );
    }
    if (!loggedWait) {
      const holderDesc = res.reason === "reap_busy" ? "reap mutex busy" : `pid=${res.holderPid || "unknown"}`;
      console.log(`[${label}] Waiting for active holder (${holderDesc}) to finish...`);
      loggedWait = true;
    }
    sleepSyncMs(Math.max(1, Math.min(pollMs, afterRemainingMs)));
  }

  try {
    return fn();
  } finally {
    releaseLock();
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

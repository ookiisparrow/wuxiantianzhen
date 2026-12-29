import type fs from "node:fs";

export type FileLockDecision =
  | { reapable: true }
  | { reapable: false; holderPid: number | null };

export interface TryAcquireFileLockOptions {
  payload: string;
  evaluateLock: (stat: fs.Stats, raw: string) => FileLockDecision;
  matchesOwner: (raw: string) => boolean;
  maxReapWaitMs?: number;
  reapPollMs?: number;
  reapCorruptGraceMs?: number;
  maxAttempts?: number;
  label?: string;
  warn?: (message: string) => void;
}

export type TryAcquireFileLockResult =
  | { acquired: true; lockPath: string; release: () => void }
  | {
    acquired: false;
    lockPath: string;
    holderPid: number;
    reason: "held" | "reap_busy" | "contended";
    preservedReapPath?: string;
  };

export interface CrossWorktreeLockOptions {
  maxWaitMs?: number;
  pollMs?: number;
  corruptGraceMs?: number;
  reapCorruptGraceMs?: number;
  isPidAlive?: (pid: number) => boolean;
  label?: string;
  warn?: (message: string) => void;
}

export class CrossWorktreeLockTimeoutError extends Error {
  code: string;
  constructor(message: string);
}

export function resolveGitCommonLockPath(rootDir: string, lockFilename?: string): string | null;
export function isPidAlive(pid: number): boolean;
export function tryAcquireFileLockWithReap(
  lockPath: string,
  opts: TryAcquireFileLockOptions,
): TryAcquireFileLockResult;
export function withCrossWorktreeLock<T>(
  lockPath: string | null,
  fn: () => T,
  opts?: CrossWorktreeLockOptions,
): T;
export function runAllVerifyGates(
  rootDir?: string,
  opts?: { skipLock?: boolean; lockPath?: string | null; lockOpts?: CrossWorktreeLockOptions },
): { ok: boolean; exitCode: number; steps: Array<{ name: string; ok: boolean; durationMs: number }>; receipt: Record<string, unknown> | null };

#!/usr/bin/env node
/**
 * Lightweight Antigravity PreInvocation hook that records the repository's
 * starting HEAD and working-tree hash once per user turn (`invocationNum === 0`).
 *
 * `stop-complex-diff-guard.mjs` compares the turn's ending state against this
 * snapshot so read-only turns in an already-dirty repo are never blocked, while
 * complex changes committed mid-turn still trigger AI review before stopping.
 */
import fs from "node:fs";
import path from "node:path";
import { computeWorktreeState, isMainModule, resolveGitToplevel } from "../verify-receipt.mjs";

export const TURN_SNAPSHOT_REL_PATH = path.join("scratch", ".stop-guard-turn.json");

export function getTurnSnapshotPath(artifactDirectoryPath) {
  if (typeof artifactDirectoryPath !== "string" || artifactDirectoryPath.trim().length === 0) {
    return null;
  }
  return path.join(artifactDirectoryPath, TURN_SNAPSHOT_REL_PATH);
}

export function resolveFallbackCwd(payload) {
  if (typeof payload?.cwd === "string" && payload.cwd.trim().length > 0) {
    return payload.cwd;
  }
  if (
    Array.isArray(payload?.workspacePaths) &&
    typeof payload.workspacePaths[0] === "string" &&
    payload.workspacePaths[0].trim().length > 0
  ) {
    return payload.workspacePaths[0];
  }
  return process.cwd();
}

export function handlePreInvocationPayload(payload) {
  if (!payload || typeof payload !== "object") {
    return {};
  }
  if (typeof payload.invocationNum === "number" && payload.invocationNum !== 0) {
    return {};
  }

  const snapshotPath = getTurnSnapshotPath(payload.artifactDirectoryPath);
  if (!snapshotPath) {
    return {};
  }

  const repoRoot = resolveGitToplevel(resolveFallbackCwd(payload));
  if (!repoRoot || !fs.existsSync(path.join(repoRoot, "scripts/verify-receipt.mjs"))) {
    return {};
  }

  const state = computeWorktreeState(repoRoot);
  if (!state.ok) {
    return {};
  }

  const snapshot = {
    schemaVersion: 1,
    conversationId: typeof payload.conversationId === "string" ? payload.conversationId : "",
    repoRoot,
    startHead: state.commit,
    startTreeHash: state.worktreeTreeHash,
    recordedAt: new Date().toISOString(),
  };

  try {
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
    const tmpPath = `${snapshotPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, snapshotPath);
  } catch {
    // Best-effort snapshot; never disrupt model invocation.
  }

  return {};
}

function readStdinSync() {
  if (process.stdin.isTTY) return "";
  return fs.readFileSync(0, "utf8");
}

function main() {
  const raw = readStdinSync().trim();
  if (raw.length > 0) {
    try {
      const payload = JSON.parse(raw);
      handlePreInvocationPayload(payload);
    } catch {
      // Fail open.
    }
  }
  process.stdout.write("{}\n");
  process.exit(0);
}

if (isMainModule(import.meta.url)) {
  main();
}

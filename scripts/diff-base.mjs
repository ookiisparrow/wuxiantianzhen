#!/usr/bin/env node
/**
 * Shared git diff-base resolver for diff-scoped repository guards
 * (`scripts/check-html-preview.mjs` and `scripts/guard-env.mjs`).
 *
 * Ensures guards check both uncommitted local edits AND committed changes in
 * clean worktrees / GitHub Actions PR & push contexts so CI never silently
 * checks 0 files.
 */
import { execFileSync } from "node:child_process";

export const ZERO_SHA = "0000000000000000000000000000000000000000";

function tryGit(rootDir, args) {
  try {
    const out = execFileSync("git", ["-c", "core.quotepath=false", ...args], {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, out };
  } catch (err) {
    const stderr = err && typeof err === "object" && "stderr" in err ? String(err.stderr ?? "") : String(err);
    return { ok: false, out: "", error: stderr.trim() || String(err) };
  }
}

export function parseBaseFlag(argv = process.argv.slice(2), env = process.env) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base" && argv[i + 1]) return argv[i + 1].trim();
    if (arg.startsWith("--base=")) return arg.slice("--base=".length).trim();
  }
  const fromEnv = typeof env?.WXTZ_DIFF_BASE === "string" ? env.WXTZ_DIFF_BASE.trim() : "";
  return fromEnv || null;
}

function resolveCommit(rootDir, ref) {
  if (!ref || ref === ZERO_SHA || /^0+$/.test(ref)) return null;
  const res = tryGit(rootDir, ["rev-parse", "--verify", `${ref}^{commit}`]);
  return res.ok ? res.out.trim() : null;
}

export function hasWorktreeChanges(rootDir) {
  const res = tryGit(rootDir, ["status", "--porcelain=v1", "-uall"]);
  return res.ok && res.out.trim().length > 0;
}

export function resolveDiffBase(rootDir, opts = {}) {
  const env = opts.env ?? process.env;
  const isCi = env?.CI === "true" || env?.GITHUB_ACTIONS === "true";
  const explicitRaw = opts.explicitBase ?? null;
  const head = resolveCommit(rootDir, "HEAD");
  if (!head) {
    return { base: null, range: null, label: "no-git-head" };
  }

  const explicitCommit = resolveCommit(rootDir, explicitRaw);
  if (explicitCommit) {
    const mb = tryGit(rootDir, ["merge-base", explicitCommit, head]);
    const effectiveBase = mb.ok && mb.out.trim() ? mb.out.trim() : explicitCommit;
    return {
      base: effectiveBase,
      range: `${effectiveBase}..HEAD`,
      label: `base=${effectiveBase.slice(0, 7)}`,
    };
  }

  const originMain = resolveCommit(rootDir, "origin/main");
  if (originMain && originMain !== head) {
    const mb = tryGit(rootDir, ["merge-base", originMain, head]);
    if (mb.ok && mb.out.trim() && mb.out.trim() !== head) {
      const base = mb.out.trim();
      return {
        base,
        range: `${base}..HEAD`,
        label: `origin/main(${base.slice(0, 7)})`,
      };
    }
  }

  const dirty = hasWorktreeChanges(rootDir);
  const explicitWasZero = Boolean(explicitRaw && /^0+$/.test(explicitRaw));
  if (isCi || explicitWasZero || !dirty) {
    const parent = resolveCommit(rootDir, "HEAD~1");
    if (parent) {
      return {
        base: parent,
        range: `${parent}..HEAD`,
        label: `HEAD~1(${parent.slice(0, 7)})`,
      };
    }
  }

  return { base: null, range: null, label: "worktree-only" };
}

function unquoteGitPath(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

export function collectChangedRepoFiles(rootDir, opts = {}) {
  const includeDeleted = Boolean(opts.includeDeleted);
  const pathspecs = Array.isArray(opts.pathspecs) ? opts.pathspecs.filter(Boolean) : [];
  const baseInfo = resolveDiffBase(rootDir, {
    explicitBase: opts.explicitBase ?? null,
    env: opts.env ?? process.env,
  });

  const byPath = new Map();

  // 1) Committed diff between resolved base and HEAD
  if (baseInfo.range) {
    const filter = includeDeleted ? "ACMRD" : "ACMR";
    const diffArgs = ["diff", "--name-status", `--diff-filter=${filter}`, baseInfo.range];
    if (pathspecs.length > 0) diffArgs.push("--", ...pathspecs);
    const diffRes = tryGit(rootDir, diffArgs);
    if (diffRes.ok && diffRes.out.trim()) {
      for (const line of diffRes.out.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        const status = (parts[0] ?? "").trim();
        const relPath = unquoteGitPath(parts[parts.length - 1] ?? "");
        if (!relPath) continue;
        byPath.set(relPath, { status, path: relPath, source: "diff" });
      }
    }
  }

  // 2) Uncommitted / untracked working tree changes
  const statusArgs = ["status", "--porcelain=v1", "-uall"];
  if (pathspecs.length > 0) statusArgs.push("--", ...pathspecs);
  const statusRes = tryGit(rootDir, statusArgs);
  if (statusRes.ok && statusRes.out.trim()) {
    for (const line of statusRes.out.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const status = line.slice(0, 2);
      const isDeleted = status.includes("D");
      let rel = line.slice(3).trim();
      if (rel.includes(" -> ")) rel = rel.split(" -> ").pop().trim();
      rel = unquoteGitPath(rel);
      if (!rel) continue;
      if (isDeleted && !includeDeleted) {
        byPath.delete(rel);
        continue;
      }
      byPath.set(rel, { status: status.trim() || "M", path: rel, source: "worktree" });
    }
  }

  const entries = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  const scope = baseInfo.range ? `${baseInfo.label}..HEAD + worktree` : "worktree";
  return {
    base: baseInfo.base,
    range: baseInfo.range,
    scope,
    entries,
    files: entries.map((e) => e.path),
  };
}

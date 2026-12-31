import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256Hex } from "./redaction.ts";
import {
  VALIDATOR_HASH_FILES,
  WATCHED_PACKAGES,
  type WatchedPackage,
  type WatchedTreeState,
} from "./types.ts";

const EXCLUDED_RUNTIME_RE =
  /(?:^|\/)(?:__tests__|__repro__|dist|node_modules)\/|\.test\.[cm]?[jt]sx?$|packages\/mp-weaver\/project\.private\.config\.json$/;

export function isWatchedRuntimeFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  return !EXCLUDED_RUNTIME_RE.test(norm);
}

function runGit(repoRoot: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function readGitHead(repoRoot: string): { gitHead: string; shortCommit: string } {
  const gitHead = runGit(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();
  const shortCommit = gitHead.slice(0, 7);
  return { gitHead, shortCommit };
}

function listRuntimeFilesForPackage(repoRoot: string, pkg: WatchedPackage): string[] {
  const raw = runGit(repoRoot, [
    "-c",
    "core.quotepath=false",
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    pkg,
  ]);
  const unique = new Set<string>();
  for (const rel of raw.split("\0")) {
    if (!rel) continue;
    const norm = rel.replace(/\\/g, "/");
    if (!isWatchedRuntimeFile(norm)) continue;
    const abs = path.join(repoRoot, norm);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) unique.add(norm);
  }
  return [...unique].sort();
}

function hashFileList(repoRoot: string, relFiles: readonly string[]): string {
  const lines: string[] = [];
  for (const rel of [...relFiles].sort()) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      lines.push(`${rel}\0MISSING\n`);
      continue;
    }
    const digest = sha256Hex(fs.readFileSync(abs));
    lines.push(`${rel}\0${digest}\n`);
  }
  return sha256Hex(lines.join(""));
}

function findDirtyWatchedRuntimeFiles(repoRoot: string): string[] {
  const raw = runGit(repoRoot, [
    "-c",
    "core.quotepath=false",
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
    "--",
    ...WATCHED_PACKAGES,
  ]);
  const dirty: string[] = [];
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const rel = entry.slice(3).replace(/\\/g, "/");
    if (isWatchedRuntimeFile(rel)) dirty.push(rel);
    if (status.includes("R") || status.includes("C")) {
      const orig = tokens[i + 1]?.replace(/\\/g, "/");
      if (orig && isWatchedRuntimeFile(orig)) dirty.push(orig);
      i++;
    }
  }
  return [...new Set(dirty)].sort();
}

export function computeWatchedTreeState(repoRoot: string): WatchedTreeState {
  const { gitHead, shortCommit } = readGitHead(repoRoot);
  const packageTreeHashes = {} as Record<WatchedPackage, string>;
  for (const pkg of WATCHED_PACKAGES) {
    const files = listRuntimeFilesForPackage(repoRoot, pkg);
    packageTreeHashes[pkg] = hashFileList(repoRoot, files);
  }
  const watchedTreeHash = sha256Hex(canonicalJson(packageTreeHashes));
  const validatorDigest = hashFileList(repoRoot, VALIDATOR_HASH_FILES);
  const dirtyRuntimeFiles = findDirtyWatchedRuntimeFiles(repoRoot);
  return {
    gitHead,
    shortCommit,
    watchedWorktreeClean: dirtyRuntimeFiles.length === 0,
    dirtyRuntimeFiles,
    watchedTreeHash,
    packageTreeHashes,
    validatorDigest,
  };
}

export function diffWatchedPackages(
  expected: Readonly<Record<WatchedPackage, string>>,
  actual: Readonly<Record<WatchedPackage, string>>,
): WatchedPackage[] {
  return WATCHED_PACKAGES.filter((pkg) => expected[pkg] !== actual[pkg]);
}

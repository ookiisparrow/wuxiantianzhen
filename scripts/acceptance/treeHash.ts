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
  const shortCommit = runGit(repoRoot, ["rev-parse", "--short", gitHead]).trim().toLowerCase();
  return { gitHead, shortCommit };
}

export function resolveGitCommit(repoRoot: string, commitRef: string): { gitHead: string; shortCommit: string } {
  const trimmed = commitRef.trim();
  if (!/^[0-9a-f]{7,40}$/i.test(trimmed)) {
    throw new Error(`ARTIFACT_INVALID_RUN_VERSION: invalid commit ref "${commitRef}"`);
  }
  try {
    const gitHead = runGit(repoRoot, ["rev-parse", "--verify", `${trimmed}^{commit}`]).trim().toLowerCase();
    return { gitHead, shortCommit: runGit(repoRoot, ["rev-parse", "--short", gitHead]).trim().toLowerCase() };
  } catch (err) {
    throw new Error(
      `ARTIFACT_UNKNOWN_COMMIT: cannot resolve run commit "${trimmed}" in git history (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

function hashCommittedPackage(repoRoot: string, gitHead: string, pkg: WatchedPackage): string {
  const raw = runGit(repoRoot, ["-c", "core.quotepath=false", "ls-tree", "-r", "-z", gitHead, "--", pkg]);
  const blobByPath = new Map<string, string>();
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const tabIdx = record.indexOf("\t");
    if (tabIdx <= 0) continue;
    const [mode, objType, objSha] = record.slice(0, tabIdx).trim().split(/\s+/);
    const norm = record.slice(tabIdx + 1).replace(/\\/g, "/");
    if (objType !== "blob" || mode === "120000" || !objSha) continue;
    if (!isWatchedRuntimeFile(norm)) continue;
    blobByPath.set(norm, objSha);
  }

  const sortedPaths = [...blobByPath.keys()].sort();
  if (sortedPaths.length === 0) return sha256Hex("");

  const oids = sortedPaths.map((rel) => {
    const oid = blobByPath.get(rel);
    if (!oid) throw new Error(`Missing blob OID for ${rel}`);
    return oid;
  });
  const batchBuf = execFileSync("git", ["cat-file", "--batch"], {
    cwd: repoRoot,
    input: Buffer.from(`${oids.join("\n")}\n`, "utf8"),
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const lines: string[] = [];
  let offset = 0;
  for (const rel of sortedPaths) {
    const nl = batchBuf.indexOf(0x0a, offset);
    if (nl < 0) throw new Error(`Unexpected git cat-file --batch EOF before ${rel}`);
    const header = batchBuf.subarray(offset, nl).toString("utf8").trim();
    const parts = header.split(/\s+/);
    const byteLen = Number(parts[2]);
    if (parts[1] !== "blob" || !Number.isSafeInteger(byteLen) || byteLen < 0) {
      throw new Error(`Unexpected git cat-file --batch header for ${rel}: "${header}"`);
    }
    const bodyStart = nl + 1;
    const bodyEnd = bodyStart + byteLen;
    if (bodyEnd > batchBuf.length) {
      throw new Error(`Truncated git cat-file --batch body for ${rel}`);
    }
    const digest = sha256Hex(batchBuf.subarray(bodyStart, bodyEnd));
    lines.push(`${rel}\0${digest}\n`);
    offset = bodyEnd + 1;
  }
  if (offset !== batchBuf.length) {
    throw new Error(`Trailing bytes in git cat-file --batch output (${batchBuf.length - offset} bytes)`);
  }
  return sha256Hex(lines.join(""));
}

export function computeCommittedWatchedTreeState(
  repoRoot: string,
  commitRef: string,
): {
  gitHead: string;
  shortCommit: string;
  watchedTreeHash: string;
  packageTreeHashes: Record<WatchedPackage, string>;
} {
  const { gitHead, shortCommit } = resolveGitCommit(repoRoot, commitRef);
  const packageTreeHashes = {} as Record<WatchedPackage, string>;
  for (const pkg of WATCHED_PACKAGES) {
    packageTreeHashes[pkg] = hashCommittedPackage(repoRoot, gitHead, pkg);
  }
  const watchedTreeHash = sha256Hex(canonicalJson(packageTreeHashes));
  return { gitHead, shortCommit, watchedTreeHash, packageTreeHashes };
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

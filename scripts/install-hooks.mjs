#!/usr/bin/env node
/**
 * Idempotently activates repository-tracked Git hooks (`.githooks/pre-push`).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function installGitHooks(rootDir = ROOT) {
  const prePushPath = path.join(rootDir, ".githooks/pre-push");
  if (!fs.existsSync(prePushPath)) {
    throw new Error(`Missing hook file: ${prePushPath}`);
  }
  fs.chmodSync(prePushPath, 0o755);
  execFileSync("git", ["config", "--local", "core.hooksPath", ".githooks"], {
    cwd: rootDir,
    stdio: "inherit",
  });
  const actual = execFileSync("git", ["config", "--local", "--get", "core.hooksPath"], {
    cwd: rootDir,
    encoding: "utf8",
  }).trim();
  if (actual !== ".githooks") {
    throw new Error(`Expected core.hooksPath=.githooks, got ${actual}`);
  }
  return { ok: true, hooksPath: actual, prePushPath };
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const res = installGitHooks(ROOT);
  console.log(`[hooks:install] OK — core.hooksPath=${res.hooksPath}，已启用 .githooks/pre-push 防推坏代码锁。`);
}

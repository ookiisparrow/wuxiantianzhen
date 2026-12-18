#!/usr/bin/env node
/**
 * Idempotently activates repository-tracked Git hooks (`.githooks/pre-commit`
 * and `.githooks/pre-push`).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT, isMainModule } from "./verify-receipt.mjs";

const REQUIRED_HOOKS = ["pre-commit", "pre-push"];

export function installGitHooks(rootDir = ROOT) {
  const hookPaths = [];
  for (const name of REQUIRED_HOOKS) {
    const hookPath = path.join(rootDir, ".githooks", name);
    if (!fs.existsSync(hookPath)) {
      throw new Error(`Missing hook file: ${hookPath}`);
    }
    fs.chmodSync(hookPath, 0o755);
    hookPaths.push(hookPath);
  }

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
  return {
    ok: true,
    hooksPath: actual,
    preCommitPath: hookPaths[0],
    prePushPath: hookPaths[1],
    hookPaths,
  };
}

if (isMainModule(import.meta.url)) {
  const res = installGitHooks(ROOT);
  console.log(`[hooks:install] OK — core.hooksPath=${res.hooksPath}，已启用 .githooks/pre-commit 与 .githooks/pre-push 门禁锁。`);
}

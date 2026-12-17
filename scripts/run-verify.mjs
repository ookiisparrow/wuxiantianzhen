#!/usr/bin/env node
/**
 * Single entrypoint for `npm run verify`.
 * Runs all 11 repository gates in strict order and writes an anti-forgery local
 * receipt to `.local-dev/verify-receipt.json` ONLY when every gate passes and
 * the worktree did not mutate mid-run.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RECEIPT_REL_PATH,
  REQUIRED_VERIFY_STEPS,
  ROOT,
  clearStaleReceiptIfMatching,
  computeWorktreeState,
  writeVerifyReceipt,
} from "./verify-receipt.mjs";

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

export function runAllVerifyGates(rootDir = ROOT) {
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
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const result = runAllVerifyGates(ROOT);
  process.exit(result.exitCode);
}

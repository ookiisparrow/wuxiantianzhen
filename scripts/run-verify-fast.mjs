#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT, isMainModule } from "./verify-receipt.mjs";

export const FAST_VERIFY_STEPS = Object.freeze([
  "guard:env",
  "check:contract-compat",
  "lint",
  "typecheck",
  "check:formal-drift",
]);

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

export function runFastVerify(testFiles = [], rootDir = ROOT) {
  const startedAtMs = Date.now();
  const npmBin = resolveNpmBinary();
  const childEnv = buildChildEnv();
  const totalSteps = FAST_VERIFY_STEPS.length + (testFiles.length > 0 ? 1 : 0);

  for (let i = 0; i < FAST_VERIFY_STEPS.length; i += 1) {
    const stepName = FAST_VERIFY_STEPS[i];
    console.log(`\n[verify:fast] (${i + 1}/${totalSteps}) npm run ${stepName}`);
    const res = spawnSync(npmBin, ["run", stepName], {
      cwd: rootDir,
      env: childEnv,
      stdio: "inherit",
    });
    const exitCode = res.status ?? 1;
    if (exitCode !== 0) {
      console.error(`\n[verify:fast] FAILED at step "${stepName}" (exit ${exitCode}).`);
      return { ok: false, exitCode };
    }
  }

  if (testFiles.length > 0) {
    console.log(`\n[verify:fast] (${totalSteps}/${totalSteps}) node scripts/run-tests.mjs ${testFiles.join(" ")}`);
    const res = spawnSync(process.execPath, ["scripts/run-tests.mjs", ...testFiles], {
      cwd: rootDir,
      env: childEnv,
      stdio: "inherit",
    });
    const exitCode = res.status ?? 1;
    if (exitCode !== 0) {
      console.error(`\n[verify:fast] FAILED at targeted tests (exit ${exitCode}).`);
      return { ok: false, exitCode };
    }
  }

  const totalSec = ((Date.now() - startedAtMs) / 1000).toFixed(1);
  console.log(`\n[verify:fast] PASSED (${totalSteps}/${totalSteps}) in ${totalSec}s`);
  return { ok: true, exitCode: 0 };
}

if (isMainModule(import.meta.url)) {
  const testFiles = process.argv.slice(2).filter((arg) => arg !== "--" && !arg.startsWith("-"));
  const result = runFastVerify(testFiles, ROOT);
  process.exit(result.exitCode);
}

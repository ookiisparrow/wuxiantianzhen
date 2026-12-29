#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { walkTestFiles } from "./audit/test-hygiene.mjs";
import { collectChangedRepoFiles, parseBaseFlag } from "./diff-base.mjs";
import { FAST_VERIFY_STEPS, runFastVerify } from "./run-verify-fast.mjs";
import { ROOT, isMainModule } from "./verify-receipt.mjs";

export const LEAF_PACKAGES = Object.freeze(["cloud", "workstation", "admin", "mp-weaver", "mp-buyer"]);
const LEAF_PACKAGE_SET = new Set(LEAF_PACKAGES);

const PACKAGE_TSCONFIGS = Object.freeze({
  cloud: ["tsconfig.json"],
  workstation: ["packages/workstation/tsconfig.json", "packages/workstation/tsconfig.inpage.json"],
  admin: ["packages/admin/tsconfig.json"],
  "mp-weaver": ["packages/mp-weaver/tsconfig.json", "packages/mp-weaver/tsconfig.test.json"],
  "mp-buyer": ["packages/mp-buyer/tsconfig.json", "packages/mp-buyer/tsconfig.test.json"],
});

const PACKAGE_OXLINT_TARGETS = Object.freeze({
  cloud: "packages/cloud/src",
  workstation: "packages/workstation/src",
  admin: "packages/admin/src",
  "mp-weaver": "packages/mp-weaver",
  "mp-buyer": "packages/mp-buyer",
});

function normalizeRelPath(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

function isTier3EscalationPath(rel) {
  return (
    rel.startsWith("packages/shared/") ||
    rel === "packages/shared" ||
    rel.startsWith("scripts/") ||
    rel === "scripts" ||
    rel.startsWith("formal/") ||
    rel === "formal" ||
    rel.startsWith(".github/") ||
    rel === ".github" ||
    rel.startsWith(".githooks/") ||
    rel.startsWith(".agents/hooks")
  );
}

function isTier0DocPath(rel) {
  if (!rel || isTier3EscalationPath(rel) || rel.startsWith("packages/")) return false;
  if (/\.html?$/i.test(rel)) return false;
  if (/\.(?:md|txt)$/i.test(rel)) return true;
  if (rel.startsWith("docs/")) return true;
  return false;
}

function isTier1HtmlPreviewPath(rel) {
  return /^(?:design|docs)\/.*\.html?$/i.test(rel);
}

export function classifyChangedFiles(rawFiles) {
  const files = [...new Set((rawFiles ?? []).map(normalizeRelPath).filter(Boolean))].sort();
  if (files.length === 0) {
    return { tier: 0, pkg: null, reason: "no changed files", files };
  }

  for (const f of files) {
    if (isTier3EscalationPath(f)) {
      return { tier: 3, pkg: null, reason: `shared/tooling/CI path "${f}"`, files };
    }
  }

  const nonDocFiles = files.filter((f) => !isTier0DocPath(f));
  if (nonDocFiles.length === 0) {
    return { tier: 0, pkg: null, reason: "pure Markdown/docs changes", files };
  }

  if (nonDocFiles.every(isTier1HtmlPreviewPath)) {
    return { tier: 1, pkg: null, reason: "HTML preview/design files only", files };
  }

  const touchedLeafPkgs = new Set();
  for (const f of nonDocFiles) {
    const m = /^packages\/([^/]+)\//.exec(f);
    if (!m || !LEAF_PACKAGE_SET.has(m[1])) {
      return { tier: 3, pkg: null, reason: `root or non-leaf path "${f}"`, files };
    }
    touchedLeafPkgs.add(m[1]);
  }

  if (touchedLeafPkgs.size === 1) {
    const [pkg] = [...touchedLeafPkgs];
    return { tier: 2, pkg, reason: `single leaf workspace package "${pkg}"`, files };
  }

  return {
    tier: 3,
    pkg: null,
    reason: `multiple packages touched (${[...touchedLeafPkgs].sort().join(", ")})`,
    files,
  };
}

function buildChildEnv() {
  const binDir = path.dirname(process.execPath);
  const currentPath = process.env.PATH ?? "";
  const sep = path.delimiter;
  const parts = currentPath.split(sep).filter(Boolean);
  const nextPath = parts[0] === binDir ? currentPath : [binDir, ...parts].join(sep);
  const env = { ...process.env, PATH: nextPath };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function resolveLocalBin(rootDir, binName) {
  const suffix = process.platform === "win32" ? ".cmd" : "";
  const local = path.join(rootDir, "node_modules/.bin", `${binName}${suffix}`);
  return fs.existsSync(local) ? local : `${binName}${suffix}`;
}

export function buildTierCommands(classification, opts = {}) {
  const rootDir = path.resolve(opts.rootDir ?? ROOT);
  const explicitBase = opts.explicitBase ?? null;
  const explicitFiles = Array.isArray(opts.explicitFiles) ? opts.explicitFiles : null;
  const nodeBin = process.execPath;
  const oxlintBin = resolveLocalBin(rootDir, "oxlint");
  const tscBin = resolveLocalBin(rootDir, "tsc");
  const baseArgs = explicitBase ? ["--base", explicitBase] : [];

  if (classification.tier === 0) {
    return [
      {
        label: "guard:env",
        bin: nodeBin,
        args: ["scripts/guard-env.mjs", ...baseArgs],
      },
    ];
  }

  if (classification.tier === 1) {
    const existingHtmlArgs =
      explicitFiles && explicitFiles.length > 0
        ? explicitFiles
            .map(normalizeRelPath)
            .filter((f) => isTier1HtmlPreviewPath(f) && fs.existsSync(path.join(rootDir, f)))
        : [];
    const htmlArgs =
      existingHtmlArgs.length > 0 ? existingHtmlArgs : ["--changed", ...baseArgs];
    return [
      {
        label: "guard:env",
        bin: nodeBin,
        args: ["scripts/guard-env.mjs", ...baseArgs],
      },
      {
        label: "check:html-preview",
        bin: nodeBin,
        args: ["scripts/check-html-preview.mjs", ...htmlArgs],
      },
    ];
  }

  if (classification.tier === 2 && classification.pkg) {
    const pkg = classification.pkg;
    const baseLintTarget = PACKAGE_OXLINT_TARGETS[pkg];
    const extraPkgLintFiles = classification.files.filter(
      (f) =>
        f.startsWith(`packages/${pkg}/`) &&
        !f.startsWith(`${baseLintTarget}/`) &&
        /\.(?:[cm]?[jt]sx?)$/.test(f) &&
        fs.existsSync(path.join(rootDir, f)),
    );
    const pkgTests = walkTestFiles(rootDir)
      .map((abs) => path.relative(rootDir, abs).replace(/\\/g, "/"))
      .filter((rel) => rel.startsWith(`packages/${pkg}/`));

    const cmds = [
      {
        label: "link:workspaces",
        bin: nodeBin,
        args: ["scripts/link-workspaces.mjs"],
      },
      {
        label: "guard:env",
        bin: nodeBin,
        args: ["scripts/guard-env.mjs", ...baseArgs],
      },
      {
        label: `oxlint:${pkg}`,
        bin: oxlintBin,
        args: ["--type-aware", "-c", ".oxlintrc.json", baseLintTarget, ...extraPkgLintFiles],
      },
    ];

    for (const tsconfigRel of PACKAGE_TSCONFIGS[pkg] ?? []) {
      cmds.push({
        label: `tsc:${tsconfigRel}`,
        bin: tscBin,
        args: ["-p", tsconfigRel, "--noEmit"],
      });
    }

    if (pkg === "cloud" || pkg === "admin") {
      cmds.push({
        label: "ts7-semantic-guards",
        bin: nodeBin,
        args: ["scripts/lint/ts7-semantic-guards.mjs"],
      });
    }

    if (pkgTests.length > 0) {
      cmds.push({
        label: `test:${pkg}`,
        bin: nodeBin,
        args: ["scripts/run-tests.mjs", ...pkgTests],
      });
    }

    return cmds;
  }

  return FAST_VERIFY_STEPS.map((step) => ({
    label: `verify:fast(${step})`,
    bin: "npm",
    args: ["run", step],
  }));
}

export function parseVerifyChangedArgs(argv = process.argv.slice(2), env = process.env) {
  const explicitBase = parseBaseFlag(argv, env);
  let dryRun = false;
  let json = false;
  const positionalFiles = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--base") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--base=")) continue;
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown CLI flag for verify:changed: ${arg}`);
    }
    positionalFiles.push(arg);
  }

  return {
    explicitBase,
    dryRun,
    json,
    explicitFiles: positionalFiles.length > 0 ? positionalFiles : null,
  };
}

export function runVerifyChanged(opts = {}) {
  const rootDir = path.resolve(opts.rootDir ?? ROOT);
  const explicitBase = opts.explicitBase ?? null;
  const dryRun = Boolean(opts.dryRun);
  const quiet = Boolean(opts.quiet);
  const explicitFiles = Array.isArray(opts.explicitFiles) ? opts.explicitFiles : null;
  const startedAt = performance.now();

  let scope = "explicit-args";
  let rawFiles = explicitFiles;
  if (!rawFiles) {
    const diff = collectChangedRepoFiles(rootDir, {
      explicitBase,
      includeDeleted: true,
    });
    scope = diff.scope;
    rawFiles = diff.files;
  }

  const classification = classifyChangedFiles(rawFiles);
  const planned = buildTierCommands(classification, {
    rootDir,
    explicitBase,
    explicitFiles,
  });
  const commandLabels = planned.map((c) => c.label);

  const log = (msg) => {
    if (!quiet) console.log(msg);
  };

  log(
    `[verify:changed] Tier ${classification.tier}${classification.pkg ? ` (${classification.pkg})` : ""} — ${classification.reason} [scope=${scope}, files=${classification.files.length}]`,
  );

  if (dryRun) {
    return {
      ok: true,
      exitCode: 0,
      dryRun: true,
      tier: classification.tier,
      pkg: classification.pkg,
      reason: classification.reason,
      scope,
      files: classification.files,
      commands: commandLabels,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  if (classification.tier === 3 && !quiet) {
    const fastRes = runFastVerify([], rootDir);
    return {
      ok: fastRes.ok,
      exitCode: fastRes.exitCode,
      dryRun: false,
      tier: 3,
      pkg: null,
      reason: classification.reason,
      scope,
      files: classification.files,
      commands: commandLabels,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  const childEnv = buildChildEnv();
  const execList =
    classification.tier === 3
      ? [
          {
            label: "verify:fast",
            bin: process.execPath,
            args: ["scripts/run-verify-fast.mjs"],
          },
        ]
      : planned;

  for (let i = 0; i < execList.length; i += 1) {
    const step = execList[i];
    log(`\n[verify:changed] (${i + 1}/${execList.length}) ${step.label}`);
    const res = spawnSync(step.bin, step.args, {
      cwd: rootDir,
      env: childEnv,
      stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
      encoding: quiet ? "utf8" : undefined,
    });
    const exitCode = res.status ?? 1;
    if (exitCode !== 0) {
      if (!quiet) {
        console.error(`\n[verify:changed] FAILED at "${step.label}" (exit ${exitCode}).`);
      }
      return {
        ok: false,
        exitCode,
        failedStep: step.label,
        errorOutput: quiet ? `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim() : undefined,
        dryRun: false,
        tier: classification.tier,
        pkg: classification.pkg,
        reason: classification.reason,
        scope,
        files: classification.files,
        commands: commandLabels,
        durationMs: Math.round(performance.now() - startedAt),
      };
    }
  }

  const durationMs = Math.round(performance.now() - startedAt);
  log(`\n[verify:changed] PASSED Tier ${classification.tier} in ${(durationMs / 1000).toFixed(2)}s`);
  return {
    ok: true,
    exitCode: 0,
    dryRun: false,
    tier: classification.tier,
    pkg: classification.pkg,
    reason: classification.reason,
    scope,
    files: classification.files,
    commands: commandLabels,
    durationMs,
  };
}

if (isMainModule(import.meta.url)) {
  const parsed = parseVerifyChangedArgs(process.argv.slice(2), process.env);
  const report = runVerifyChanged({
    rootDir: ROOT,
    explicitBase: parsed.explicitBase,
    explicitFiles: parsed.explicitFiles,
    dryRun: parsed.dryRun,
    quiet: parsed.json,
  });
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }
  process.exit(report.exitCode);
}

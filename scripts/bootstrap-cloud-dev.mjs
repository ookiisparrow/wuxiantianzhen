#!/usr/bin/env node
/**
 * Idempotent Cloud Devbox bootstrap and readiness checker for wuxiantianzhen.
 *
 * Converges a fresh or paused cloud VM to full verification parity:
 * 1. Verifies Node >= 22.9 and pnpm availability
 * 2. Unshallows Git clone when shallow (required by TLA+ SYNC_COMMIT ancestry checks)
 * 3. Installs frozen pnpm dependencies and links @wxtz/* workspaces
 * 4. Activates .githooks (core.hooksPath=.githooks)
 * 5. Ensures Java >= 11 and pinned .tools/formal/tla2tools.jar (v1.7.4 SHA-256)
 */
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { installGitHooks } from "./install-hooks.mjs";
import { ROOT, isMainModule } from "./verify-receipt.mjs";

export const TLA_JAR_REL_PATH = ".tools/formal/tla2tools.jar";
export const TLA_JAR_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

export function parseBootstrapArgs(argv) {
  const opts = {
    check: false,
    nonInteractive: false,
    json: false,
    skipUnshallow: false,
    skipInstall: false,
    skipFormal: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--check") opts.check = true;
    else if (arg === "--non-interactive") opts.nonInteractive = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--skip-unshallow") opts.skipUnshallow = true;
    else if (arg === "--skip-install") opts.skipInstall = true;
    else if (arg === "--skip-formal") opts.skipFormal = true;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function defaultRunText(cmd, args, cwd) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status ?? 1,
    stdout: String(res.stdout ?? "").trim(),
    stderr: String(res.stderr ?? "").trim(),
  };
}

function parseJavaMajor(text) {
  const m = String(text ?? "").match(/version\s+"(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  const major = Number(m[1]);
  if (major === 1 && m[2]) return Number(m[2]);
  return Number.isFinite(major) ? major : null;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function defaultCheckJava(cwd, env = process.env) {
  const candidates = [];
  if (env.JAVA_HOME) {
    candidates.push(path.join(env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java"));
  }
  candidates.push("java");
  for (const bin of candidates) {
    const res = defaultRunText(bin, ["-version"], cwd);
    const ver = parseJavaMajor(`${res.stderr}\n${res.stdout}`);
    if (res.ok && ver !== null && ver >= 11) {
      return { ok: true, major: ver, bin };
    }
  }
  return { ok: false, major: null, bin: null };
}

export function inspectCloudDevReadiness(rootDir = ROOT, deps = {}) {
  const env = deps.env ?? process.env;
  const runText = deps.runText ?? defaultRunText;
  const fsExists = deps.fsExists ?? fs.existsSync;
  const computeSha256 = deps.computeSha256 ?? sha256File;
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const checkJava = deps.checkJava ?? ((cwd) => defaultCheckJava(cwd, env));

  const [major = 0, minor = 0] = String(nodeVersion).split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 9);

  const pnpmRes = runText("pnpm", ["--version"], rootDir);
  const pnpmOk = pnpmRes.ok && pnpmRes.stdout.length > 0;

  const hasTs = fsExists(path.join(rootDir, "node_modules/typescript"));
  const hasOxlint = fsExists(path.join(rootDir, "node_modules/oxlint"));
  const hasLinks = fsExists(path.join(rootDir, "node_modules/@wxtz/cloud"));
  const depsOk = hasTs && hasOxlint && hasLinks;

  const shallowRes = runText("git", ["rev-parse", "--is-shallow-repository"], rootDir);
  const isShallow = shallowRes.ok && shallowRes.stdout === "true";
  const gitHistoryOk = shallowRes.ok && !isShallow;

  const hooksRes = runText("git", ["config", "--local", "--get", "core.hooksPath"], rootDir);
  const hooksPath = hooksRes.ok ? hooksRes.stdout : "";
  const hooksOk = hooksPath === ".githooks";

  const javaInfo = checkJava(rootDir);
  const jarPath = path.join(rootDir, TLA_JAR_REL_PATH);
  let jarSha256 = null;
  let jarOk = false;
  if (fsExists(jarPath)) {
    try {
      jarSha256 = computeSha256(jarPath);
      jarOk = jarSha256 === TLA_JAR_SHA256;
    } catch (_err) {
      jarOk = false;
    }
  }

  const checks = [
    {
      id: "node",
      ok: nodeOk,
      detail: `v${nodeVersion} (requires >=22.9.0)`,
      hint: "Install Node.js >=22.9.0",
    },
    {
      id: "pnpm",
      ok: pnpmOk,
      detail: pnpmOk ? `v${pnpmRes.stdout}` : "pnpm not found on PATH",
      hint: "Install pnpm 11.x (matching packageManager in package.json)",
    },
    {
      id: "git-history",
      ok: gitHistoryOk,
      detail: !shallowRes.ok
        ? "unable to inspect git history"
        : isShallow
          ? "shallow clone detected (breaks TLA+ SYNC_COMMIT ancestry checks)"
          : "full git history available",
      hint: "Run `git fetch --unshallow origin`",
    },
    {
      id: "deps",
      ok: depsOk,
      detail: depsOk
        ? "node_modules + @wxtz/* workspace links ready"
        : `missing: ${[!hasTs && "typescript", !hasOxlint && "oxlint", !hasLinks && "@wxtz/* links"].filter(Boolean).join(", ")}`,
      hint: "Run `pnpm install --frozen-lockfile && npm run link:workspaces`",
    },
    {
      id: "git-hooks",
      ok: hooksOk,
      detail: hooksOk ? "core.hooksPath=.githooks" : `core.hooksPath=${hooksPath || "(unset)"}`,
      hint: "Run `npm run hooks:install`",
    },
    {
      id: "formal-toolchain",
      ok: javaInfo.ok && jarOk,
      detail:
        javaInfo.ok && jarOk
          ? `JDK ${javaInfo.major} + tla2tools.jar v1.7.4 (sha256:${String(jarSha256).slice(0, 12)})`
          : !javaInfo.ok
            ? "Java >= 11 not found"
            : !jarSha256
              ? `missing ${TLA_JAR_REL_PATH}`
              : `tla2tools.jar SHA-256 mismatch (${jarSha256.slice(0, 12)})`,
      hint: "Run `node scripts/formal/check-dispatch-reship.mjs --bootstrap-only`",
    },
  ];

  return {
    ok: checks.every((c) => c.ok),
    checks,
    byId: Object.fromEntries(checks.map((c) => [c.id, c])),
  };
}

function runInherited(cmd, args, cwd) {
  execFileSync(cmd, args, {
    cwd,
    stdio: "inherit",
    env: process.env,
  });
}

export function runCloudBootstrap(rootDir = ROOT, opts = {}) {
  const before = inspectCloudDevReadiness(rootDir);
  if (opts.check) {
    return { ok: before.ok, mode: "check", actions: [], status: before };
  }

  if (!before.byId.node.ok) {
    throw new Error(`Node >= 22.9.0 required (found ${before.byId.node.detail})`);
  }
  if (!before.byId.pnpm.ok) {
    throw new Error("pnpm is required on PATH before running bootstrap:cloud");
  }

  const actions = [];

  if (!opts.skipUnshallow && !before.byId["git-history"].ok) {
    const shallowRes = defaultRunText("git", ["rev-parse", "--is-shallow-repository"], rootDir);
    if (shallowRes.ok && shallowRes.stdout === "true") {
      runInherited("git", ["fetch", "--unshallow", "origin"], rootDir);
      actions.push("git-unshallow");
    }
  }

  if (!opts.skipInstall) {
    runInherited("pnpm", ["install", "--frozen-lockfile"], rootDir);
    runInherited(process.execPath, [path.join(rootDir, "scripts/link-workspaces.mjs")], rootDir);
    actions.push("pnpm-install-and-link");
  }

  installGitHooks(rootDir);
  actions.push("hooks-install");

  if (!opts.skipFormal && !before.byId["formal-toolchain"].ok) {
    runInherited(
      process.execPath,
      [path.join(rootDir, "scripts/formal/check-dispatch-reship.mjs"), "--bootstrap-only"],
      rootDir,
    );
    actions.push("formal-bootstrap");
  }

  const after = inspectCloudDevReadiness(rootDir);
  return { ok: after.ok, mode: "bootstrap", actions, status: after };
}

function printHelp() {
  console.log(`Usage: node scripts/bootstrap-cloud-dev.mjs [options]

Options:
  --check            Read-only readiness check (exits non-zero if any prerequisite is missing)
  --non-interactive  Non-interactive output (used by .agents/environment.json)
  --json             Print structured JSON output
  --skip-unshallow   Skip git fetch --unshallow origin
  --skip-install     Skip pnpm install and link:workspaces
  --skip-formal      Skip TLA+ tla2tools.jar bootstrap
  -h, --help         Show this help message
`);
}

function main() {
  let opts;
  try {
    opts = parseBootstrapArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[bootstrap:cloud] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  try {
    const res = runCloudBootstrap(ROOT, opts);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      for (const c of res.status.checks) {
        console.log(`${c.ok ? "✔" : "✖"} ${c.id.padEnd(18)} ${c.detail}`);
        if (!c.ok && c.hint) console.log(`  → ${c.hint}`);
      }
      const prefix = opts.check ? "[bootstrap:cloud:check]" : "[bootstrap:cloud]";
      if (res.ok) {
        const applied = res.actions.length > 0 ? ` (applied: ${res.actions.join(", ")})` : "";
        console.log(`${prefix} OK — Cloud Devbox environment is aligned${applied}.`);
      } else {
        console.error(`${prefix} FAILED — one or more prerequisites are not ready.`);
      }
    }
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    console.error(`[bootstrap:cloud] ERROR — ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}

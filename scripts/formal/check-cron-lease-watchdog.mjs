#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { lexJsTs } from "../audit/js-lexer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_REL_DIR = "formal/cron-lease-watchdog";
const SPEC_FILENAME = "CronLeaseWatchdog.tla";
const MAIN_CFG_FILENAME = "CronLeaseWatchdog.cfg";
const TLA_RELEASE_TAG = "v1.7.4";
const TLA_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

export const SYNC_COMMIT = "15232c8";
export const SYNC_COVERED_SHA256 = "8e3412e7ec94345d89c1c3767c50b7ecc54510e3e7c38056c656d69c1e4644a8";
export const COVERED_FILES = Object.freeze([
  "packages/cloud/src/services/systemOpsService.ts",
  "packages/cloud/src/services/dispatch.ts",
  "packages/cloud/src/runtime/routes/system.ts",
  "packages/cloud/src/kit/resilience.ts",
  "packages/cloud/src/runtime/wxCloudAdapter.ts",
  "formal/cron-lease-watchdog/CronLeaseWatchdog.tla",
  "formal/cron-lease-watchdog/CronLeaseWatchdog.cfg",
]);

export const REQUIRED_MAIN_INVARIANTS = Object.freeze([
  "TypeOK",
  "NoDualValidLeaseInCritical",
  "LeaseTokenOwnership",
  "WatchdogNoActiveOverlap",
  "NoSwallowedExpiredLease",
  "ExhaustedFailureAlerts",
  "RunningLeaseWellFormed",
]);

export const MUTANT_EXPECTATIONS = Object.freeze({
  no_cas_acquire: ["NoDualValidLeaseInCritical"],
  no_fenced_release: ["LeaseTokenOwnership"],
  watchdog_ignores_active_lease: ["WatchdogNoActiveOverlap"],
  no_ttl_expiry_reclaim: ["NoSwallowedExpiredLease"],
  no_exhaustion_alert: ["ExhaustedFailureAlerts"],
});

function stripTlaComments(src) {
  return src.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\\\*[^\n]*/g, "");
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function parseJavaMajorVersion(javaBin) {
  const res = spawnSync(javaBin, ["-version"], { encoding: "utf8", timeout: 10_000 });
  if (res.status !== 0) return null;
  const text = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
  const m = text.match(/version\s+"(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  const major = Number(m[1]);
  if (major === 1 && m[2]) return Number(m[2]);
  return Number.isFinite(major) ? major : null;
}

function findJavaInDir(dir) {
  if (!fs.existsSync(dir)) return null;
  const exe = process.platform === "win32" ? "java.exe" : "java";
  const direct = [path.join(dir, "bin", exe), path.join(dir, "Contents/Home/bin/java")];
  for (const c of direct) {
    if (fs.existsSync(c)) return c;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = path.join(dir, entry.name);
    for (const rel of [path.join("bin", exe), "Contents/Home/bin/java"]) {
      const p = path.join(sub, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

export function findToolchain(rootDir = ROOT) {
  const toolsDir = path.join(rootDir, ".tools/formal");
  const jdkDir = path.join(toolsDir, "jdk");
  const tlaJar = path.join(toolsDir, "tla2tools.jar");

  let javaBin = null;
  let javaSource = null;

  const localJava = findJavaInDir(jdkDir);
  const localVer = localJava ? parseJavaMajorVersion(localJava) : null;
  if (localJava && localVer !== null && localVer >= 11) {
    javaBin = localJava;
    javaSource = `.tools/formal/jdk (JDK ${localVer})`;
  } else if (process.env.JAVA_HOME) {
    const envJava = findJavaInDir(process.env.JAVA_HOME);
    const envVer = envJava ? parseJavaMajorVersion(envJava) : null;
    if (envJava && envVer !== null && envVer >= 11) {
      javaBin = envJava;
      javaSource = `JAVA_HOME (JDK ${envVer})`;
    }
  }
  if (!javaBin) {
    const pathVer = parseJavaMajorVersion("java");
    if (pathVer !== null && pathVer >= 11) {
      javaBin = "java";
      javaSource = `PATH (JDK ${pathVer})`;
    }
  }

  const jarExists = fs.existsSync(tlaJar) && fs.statSync(tlaJar).isFile();
  let jarSha256 = null;
  let jarValid = false;
  if (jarExists) {
    jarSha256 = sha256File(tlaJar);
    jarValid = jarSha256 === TLA_SHA256;
  }

  return {
    available: Boolean(javaBin && jarValid),
    javaBin,
    javaSource,
    tlaJar: jarExists ? tlaJar : null,
    jarSha256,
    jarValid,
  };
}

export function readInvariantsFromCfg(cfgPath) {
  if (!fs.existsSync(cfgPath)) return [];
  const raw = stripTlaComments(fs.readFileSync(cfgPath, "utf8"));
  const lines = raw.split(/\r?\n/);
  const invs = [];
  let inInvariantsBlock = false;
  const CFG_SECTION_RE =
    /^\s*(?:SPECIFICATION|INIT|NEXT|CONSTANTS?|PROPERTIES|PROPERTY|SYMMETRY|VIEW|CONSTRAINTS?|ACTION_CONSTRAINTS?|CHECK_DEADLOCK|POSTCONDITION|ALIAS|INVARIANT|INVARIANTS)\b/;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const singleM = trimmed.match(/^INVARIANT\s+(\w+)/);
    if (singleM) {
      invs.push(singleM[1]);
      inInvariantsBlock = false;
      continue;
    }
    const blockM = trimmed.match(/^INVARIANTS(?:\s+(.*))?$/);
    if (blockM) {
      inInvariantsBlock = true;
      const rest = (blockM[1] ?? "").trim();
      if (rest) {
        for (const tok of rest.split(/\s+/)) {
          if (/^\w+$/.test(tok)) invs.push(tok);
        }
      }
      continue;
    }
    if (CFG_SECTION_RE.test(trimmed)) {
      inInvariantsBlock = false;
      continue;
    }
    if (inInvariantsBlock) {
      for (const tok of trimmed.split(/\s+/)) {
        if (/^\w+$/.test(tok)) invs.push(tok);
      }
    }
  }
  return [...new Set(invs)];
}

export function validateCronLeaseWatchdogConfigs(rootDir = ROOT) {
  const modelDir = path.join(rootDir, MODEL_REL_DIR);
  const specPath = path.join(modelDir, SPEC_FILENAME);
  const mainCfgPath = path.join(modelDir, MAIN_CFG_FILENAME);
  const mutantsDir = path.join(modelDir, "mutants");
  const errors = [];

  if (!fs.existsSync(specPath) || !fs.statSync(specPath).isFile()) {
    errors.push(`Missing TLA+ spec: ${path.relative(rootDir, specPath)}`);
  }

  let mainInvariants = [];
  if (!fs.existsSync(mainCfgPath) || !fs.statSync(mainCfgPath).isFile()) {
    errors.push(`Missing main config: ${path.relative(rootDir, mainCfgPath)}`);
  } else {
    mainInvariants = readInvariantsFromCfg(mainCfgPath);
    if (mainInvariants.length === 0) {
      errors.push(`${MAIN_CFG_FILENAME} declares 0 invariants — refusing silent pass`);
    }
    for (const req of REQUIRED_MAIN_INVARIANTS) {
      if (!mainInvariants.includes(req)) {
        errors.push(`${MAIN_CFG_FILENAME} missing required invariant '${req}' (found: [${mainInvariants.join(", ")}])`);
      }
    }
  }

  let mutantFiles = [];
  if (!fs.existsSync(mutantsDir) || !fs.statSync(mutantsDir).isDirectory()) {
    errors.push(`Missing mutants directory: ${path.relative(rootDir, mutantsDir)}`);
  } else {
    mutantFiles = fs
      .readdirSync(mutantsDir)
      .filter((f) => f.endsWith(".cfg"))
      .sort();
    const presentNames = new Set(mutantFiles.map((f) => f.replace(/\.cfg$/, "")));
    for (const [expectedName, expectedInvs] of Object.entries(MUTANT_EXPECTATIONS)) {
      if (!presentNames.has(expectedName)) {
        errors.push(`Missing required mutant config '${expectedName}.cfg' in ${path.relative(rootDir, mutantsDir)}`);
        continue;
      }
      const mutantTla = path.join(mutantsDir, `${expectedName}.tla`);
      if (fs.existsSync(mutantTla)) {
        const rawTla = fs.readFileSync(mutantTla, "utf8");
        if (!/^={4,}[ \t]*$/m.test(rawTla)) {
          errors.push(`Mutant spec '${expectedName}.tla' missing closing ==== module delimiter`);
        }
      }
      const mutantInvs = readInvariantsFromCfg(path.join(mutantsDir, `${expectedName}.cfg`));
      for (const inv of expectedInvs) {
        if (!mutantInvs.includes(inv)) {
          errors.push(`Mutant config '${expectedName}.cfg' missing expected invariant '${inv}'`);
        }
      }
    }
    if (mutantFiles.length === 0) {
      errors.push(`No mutant .cfg files found in ${path.relative(rootDir, mutantsDir)}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    specPath,
    mainCfgPath,
    mutantsDir,
    mainInvariants,
    mutantFiles,
  };
}

function parseTlcOutput(output) {
  const violatedInvs = [];
  for (const m of output.matchAll(/Error:\s+Invariant\s+(\w+)\s+is\s+violated\./g)) {
    violatedInvs.push(m[1]);
  }
  const deadlock = /Error:\s+Deadlock reached\./.test(output);
  const syntaxOrSemanticErr =
    /Semantic errors:|Lexical error|Was expecting|Parsing or semantic analysis failed|Exception in thread|TLC threw an unexpected exception/i.test(
      output,
    );
  const modelCompletedOk = /Model checking completed\. No error has been found\./.test(output);
  const statesMatch = output.match(/(\d+)\s+states generated,\s+(\d+)\s+distinct states found/);
  const states = statesMatch ? { generated: Number(statesMatch[1]), distinct: Number(statesMatch[2]) } : null;
  const elapsedMatch = output.match(/Finished in\s+(.+?)\s+at/);
  const elapsed = elapsedMatch ? elapsedMatch[1] : null;
  return { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed };
}

function runTlcIsolated(javaBin, tlaJar, specPath, cfgPath, label, mutantTlaPath = null) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-tlc-cron-${label}-`));
  try {
    const tmpSpec = path.join(workDir, SPEC_FILENAME);
    const tmpCfg = path.join(workDir, "run.cfg");
    const metaDir = path.join(workDir, "meta");
    fs.copyFileSync(specPath, tmpSpec);
    let runSpecName = SPEC_FILENAME;
    if (mutantTlaPath && fs.existsSync(mutantTlaPath)) {
      runSpecName = path.basename(mutantTlaPath);
      fs.copyFileSync(mutantTlaPath, path.join(workDir, runSpecName));
    }
    fs.copyFileSync(cfgPath, tmpCfg);
    fs.mkdirSync(metaDir, { recursive: true });

    const tlcArgs = [
      "-XX:+UseParallelGC",
      "-cp",
      tlaJar,
      "tlc2.TLC",
      "-workers",
      "auto",
      "-cleanup",
      "-metadir",
      metaDir,
      "-config",
      "run.cfg",
      runSpecName,
    ];
    const res = spawnSync(javaBin, tlcArgs, {
      cwd: workDir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000,
    });
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    return { status: res.status, output, parsed: parseTlcOutput(output) };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

const TRANSITIVE_COVERED_PREFIXES = Object.freeze([
  "packages/cloud/src/",
  "packages/shared/src/",
]);

const UNRELATED_HUB_IMPORTS = new Set([
  "packages/cloud/src/services/adminConsoleService.ts",
  "packages/cloud/src/services/governance.ts",
  "packages/cloud/src/services/fulfillment/photoReviewOps.ts",
  "packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts",
  "packages/cloud/src/ports/wxpay.ts",
  "packages/cloud/src/ports/kuaidi100.ts",
  "packages/cloud/src/ports/wechat.ts",
  "packages/cloud/src/ports/http.ts",
  "packages/cloud/src/ports/index.ts",
  "packages/cloud/src/ports/webhooks.ts",
  "packages/cloud/src/runtime/adminJwt.ts",
  "packages/cloud/src/runtime/routes/guards.ts",
  "packages/cloud/src/runtime/routes/types.ts",
  "packages/cloud/src/kit/auth.ts",
  "packages/cloud/src/kit/crypto.ts",
  "packages/cloud/src/kit/routeAuth.ts",
  "packages/cloud/src/kit/config.ts",
  "packages/cloud/src/kit/address.ts",
  "packages/cloud/src/kit/parse.ts",
  "packages/cloud/src/kit/ids.ts",
  "packages/cloud/src/kit/ledger.ts",
  "packages/cloud/src/kit/capacity.ts",
  "packages/cloud/src/kit/speed.ts",
  "packages/cloud/src/kit/funnelTransition.ts",
  "packages/cloud/src/kit/eligibility.ts",
  "packages/shared/src/regions.ts",
  "packages/shared/src/money.ts",
  "packages/shared/src/errors.ts",
  "packages/shared/src/ids.ts",
  "packages/shared/src/cst.ts",
  "packages/shared/src/businessClock.ts",
  "packages/shared/src/collections.ts",
  "packages/shared/src/clientPrimitives.ts",
  "packages/shared/src/contracts/cloudContracts.ts",
  "packages/shared/src/contracts/adminContracts.ts",
  "packages/shared/src/contracts/buyerContracts.ts",
  "packages/shared/src/contracts/metaContracts.ts",
  "packages/shared/src/contracts/sharedContractTypes.ts",
  "packages/shared/src/contracts/weaverContracts.ts",
]);

function resolveLocalModule(rootDir, fromAbs, spec) {
  let base;
  if (spec === "@wxtz/shared") {
    base = path.join(rootDir, "packages/shared/src/index.ts");
  } else if (spec.startsWith("@wxtz/shared/")) {
    base = path.join(rootDir, "packages/shared/src", spec.slice("@wxtz/shared/".length));
  } else {
    base = path.resolve(path.dirname(fromAbs), spec);
  }
  const candidates = [base];
  if (/\.[cm]?js$/.test(base)) {
    candidates.push(
      base.replace(/\.js$/, ".ts"),
      base.replace(/\.js$/, ".tsx"),
      base.replace(/\.mjs$/, ".mts"),
      base.replace(/\.cjs$/, ".cts"),
    );
  }
  candidates.push(
    `${base}.ts`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.mts"),
    path.join(base, "index.js"),
  );
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

export function collectEffectiveCronLeaseCoveredFiles(rootDir = ROOT, rootFiles = COVERED_FILES) {
  const seen = new Set(rootFiles);
  const queue = [...rootFiles];
  const mutantsDir = path.join(rootDir, MODEL_REL_DIR, "mutants");
  if (fs.existsSync(mutantsDir)) {
    for (const f of fs.readdirSync(mutantsDir).sort()) {
      if (f.endsWith(".cfg") || f.endsWith(".tla")) {
        seen.add(`${MODEL_REL_DIR}/mutants/${f}`);
      }
    }
  }

  const importRe =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(?:["'](@wxtz\/shared(?:\/[^"']+)?|\.\.?\/[^"']+)["']|`(@wxtz\/shared(?:\/[^`$]+)?|\.\.?\/[^`$]+)`)/g;

  while (queue.length > 0) {
    const rel = queue.shift();
    if (!/\.(?:[cm]?[tj]s|[tj]sx)$/.test(rel)) continue;
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const { codeNoComments } = lexJsTs(fs.readFileSync(abs, "utf8"));
    importRe.lastIndex = 0;
    let m;
    while ((m = importRe.exec(codeNoComments)) !== null) {
      const spec = m[1] ?? m[2];
      if (!spec) continue;
      const resolved = resolveLocalModule(rootDir, abs, spec);
      if (!resolved) continue;
      const targetRel = path.relative(rootDir, resolved).replace(/\\/g, "/");
      if (seen.has(targetRel)) continue;
      if (targetRel.includes("/__tests__/") || targetRel.includes("/__repro__/")) continue;
      if (UNRELATED_HUB_IMPORTS.has(targetRel)) continue;
      if (TRANSITIVE_COVERED_PREFIXES.some((prefix) => targetRel.startsWith(prefix))) {
        seen.add(targetRel);
        queue.push(targetRel);
      }
    }
  }
  return [...seen].sort();
}

export function computeCoveredFilesHash(
  rootDir = ROOT,
  effectiveCoveredFiles = collectEffectiveCronLeaseCoveredFiles(rootDir),
) {
  const hash = crypto.createHash("sha256");
  for (const rel of [...effectiveCoveredFiles].sort()) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      hash.update(`${rel}\0MISSING\n`);
      continue;
    }
    hash.update(`${rel}\0${sha256File(abs)}\n`);
  }
  return hash.digest("hex");
}

export function runSanySyntaxCheck(rootDir = ROOT, opts = {}) {
  const specPath = opts.specPath ?? path.join(rootDir, MODEL_REL_DIR, SPEC_FILENAME);
  if (!fs.existsSync(specPath) || !fs.statSync(specPath).isFile()) {
    return { ok: false, skipped: false, errors: [`Missing TLA+ spec: ${path.relative(rootDir, specPath)}`], output: "" };
  }
  const rawSpec = fs.readFileSync(specPath, "utf8");
  const specLines = rawSpec.split(/\r?\n/);
  let closingIdx = -1;
  for (let i = specLines.length - 1; i >= 0; i -= 1) {
    if (/^={4,}[ \t]*$/.test(specLines[i] ?? "")) {
      closingIdx = i;
      break;
    }
  }
  if (closingIdx < 0) {
    return { ok: false, skipped: false, errors: [`${SPEC_FILENAME} missing closing ==== module delimiter`], output: "" };
  }
  const trailing = specLines.slice(closingIdx + 1).join("\n").trim();
  if (trailing.length > 0) {
    return {
      ok: false,
      skipped: false,
      errors: [`${SPEC_FILENAME} contains trailing content after closing ====: ${trailing.slice(0, 80)}`],
      output: "",
    };
  }

  const toolchain = findToolchain(opts.toolchainRootDir ?? rootDir);
  if (!toolchain.available || !toolchain.javaBin || !toolchain.tlaJar) {
    return {
      ok: false,
      skipped: false,
      errors: ["Formal TLA+ toolchain (.tools/formal/tla2tools.jar + Java >= 11) unavailable for SANY syntax check"],
      output: "",
    };
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-sany-cron-"));
  try {
    fs.copyFileSync(specPath, path.join(workDir, SPEC_FILENAME));
    const res = spawnSync(toolchain.javaBin, ["-cp", toolchain.tlaJar, "tla2sany.SANY", SPEC_FILENAME], {
      cwd: workDir,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
    });
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const errors = [];
    if (res.status !== 0) {
      errors.push(`SANY exited with status ${res.status}`);
    }
    if (/(?:Semantic errors:|Fatal errors|Lexical error|Was expecting|Parsing or semantic analysis failed|\*\*\*\s*Errors:|Exception in thread|Aborted)/i.test(output)) {
      errors.push(`SANY reported TLA+ syntax/semantic error in ${SPEC_FILENAME}`);
    }
    if (!/Semantic processing of module CronLeaseWatchdog/.test(output)) {
      errors.push(`SANY did not complete semantic processing of module CronLeaseWatchdog`);
    }
    return { ok: errors.length === 0, skipped: false, errors, output };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function filterSourceCoveredFiles(files) {
  return files.filter((f) => !/\.(?:tla|cfg|mmd)$/.test(f) && path.posix.basename(f) !== "README.md");
}

export function checkSkillSyncParity(rootDir = ROOT, syncCommit = SYNC_COMMIT, opts = {}) {
  const skillRel = ".agents/skills/verify-cron-lease-watchdog-formal/SKILL.md";
  const skillPath = path.join(rootDir, skillRel);
  if (!fs.existsSync(skillPath)) return [`Missing ${skillRel}`];
  const src = fs.readFileSync(skillPath, "utf8");
  const errors = [];
  const m = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COMMIT\*\*[:：]\s*`([0-9a-f]{7,40})`/m);
  if (!m) {
    errors.push(`Could not parse anchored \`- **SYNC_COMMIT**：\\\`<hash>\\\`\` from ${skillRel}`);
  } else {
    const skillHash = m[1];
    if (opts.skipGit) {
      if (skillHash !== syncCommit) {
        errors.push(`SYNC_COMMIT mismatch: check-cron-lease-watchdog.mjs="${syncCommit}" vs SKILL.md="${skillHash}" — keep both synchronized`);
      }
    } else {
      try {
        const resolvedScript = execFileSync("git", ["rev-parse", "--verify", `${syncCommit}^{commit}`], {
          cwd: rootDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        const resolvedSkill = execFileSync("git", ["rev-parse", "--verify", `${skillHash}^{commit}`], {
          cwd: rootDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        if (resolvedScript !== resolvedSkill) {
          errors.push(
            `SYNC_COMMIT mismatch: check-cron-lease-watchdog.mjs="${syncCommit}" (${resolvedScript.slice(0, 12)}) vs SKILL.md="${skillHash}" (${resolvedSkill.slice(0, 12)}) — keep both synchronized`,
          );
        }
      } catch (err) {
        errors.push(
          `SYNC_COMMIT git resolution failed (script="${syncCommit}", SKILL.md="${skillHash}"): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : SYNC_COVERED_SHA256;
  if (typeof syncCoveredSha256 !== "string" || !/^[0-9a-f]{64}$/.test(syncCoveredSha256)) {
    errors.push(`SYNC_COVERED_SHA256 is missing or invalid ("${String(syncCoveredSha256 ?? "")}") — refusing fail-open`);
  } else {
    const hm = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COVERED_SHA256\*\*[:：]\s*`([0-9a-f]{64})`/m);
    if (!hm) {
      errors.push(`Could not parse anchored \`- **SYNC_COVERED_SHA256**：\\\`<sha256>\\\`\` from ${skillRel}`);
    } else if (hm[1] !== syncCoveredSha256) {
      errors.push(
        `SYNC_COVERED_SHA256 mismatch: check-cron-lease-watchdog.mjs="${syncCoveredSha256.slice(0, 12)}" vs SKILL.md="${hm[1].slice(0, 12)}" — keep both synchronized`,
      );
    }
  }
  const coveredFiles = opts.coveredFiles ?? COVERED_FILES;
  for (const rel of coveredFiles) {
    if (!src.includes(`\`${rel}\``)) {
      errors.push(`COVERED_FILES entry missing from ${skillRel}: \`${rel}\``);
    }
  }
  return errors;
}

export function evaluateCronLeaseWatchdogDrift(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const syncCommit = opts.syncCommit ?? SYNC_COMMIT;
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : SYNC_COVERED_SHA256;
  const rootFiles = opts.coveredFiles ?? COVERED_FILES;
  const effectiveCoveredFiles = collectEffectiveCronLeaseCoveredFiles(rootDir, rootFiles);
  const actualCoveredSha256 = computeCoveredFilesHash(rootDir, effectiveCoveredFiles);
  const coveredHashMatched = Boolean(syncCoveredSha256) && actualCoveredSha256 === syncCoveredSha256;
  const cfgValidation = validateCronLeaseWatchdogConfigs(rootDir);
  const skillMismatches = checkSkillSyncParity(rootDir, syncCommit, {
    skipGit: opts.skipGit,
    syncCoveredSha256,
    coveredFiles: rootFiles,
  });
  const sany = opts.skipSany
    ? { ok: true, skipped: true, errors: [], output: "" }
    : runSanySyntaxCheck(rootDir, { specPath: cfgValidation.specPath, toolchainRootDir: opts.toolchainRootDir });

  let committedDiff = "";
  let workingDiff = "";
  let staleSyncCommits = [];
  let gitError = null;
  if (!opts.skipGit) {
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", syncCommit, "HEAD"], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      committedDiff = execFileSync("git", ["diff", "--stat", `${syncCommit}..HEAD`, "--", ...effectiveCoveredFiles], {
        cwd: rootDir,
        encoding: "utf8",
      }).trim();
      workingDiff = execFileSync("git", ["status", "--short", "--", ...effectiveCoveredFiles], {
        cwd: rootDir,
        encoding: "utf8",
      }).trim();
      const sourceCoveredFiles = filterSourceCoveredFiles(effectiveCoveredFiles);
      if (sourceCoveredFiles.length > 0) {
        const revListOut = execFileSync("git", ["rev-list", "--oneline", `${syncCommit}..HEAD`, "--", ...sourceCoveredFiles], {
          cwd: rootDir,
          encoding: "utf8",
        }).trim();
        staleSyncCommits = revListOut ? revListOut.split(/\r?\n/).filter(Boolean) : [];
      }
    } catch (err) {
      gitError = err instanceof Error ? err.message : String(err);
    }
  }

  const coveredHashMismatch = coveredHashMatched
    ? null
    : `Covered files SHA-256 mismatch: expected="${String(syncCoveredSha256).slice(0, 12)}" vs actual="${actualCoveredSha256.slice(0, 12)}"`;
  const staleSyncMismatch = staleSyncCommits.length === 0
    ? null
    : `SYNC_COMMIT ${syncCommit} is stale: ${staleSyncCommits.length} commit(s) modified covered source files since SYNC_COMMIT (${staleSyncCommits.join("; ")}) — audit diffs, run full TLC, and advance SYNC_COMMIT`;
  const ok = Boolean(
    coveredHashMatched
    && staleSyncCommits.length === 0
    && !gitError
    && cfgValidation.ok
    && skillMismatches.length === 0
    && sany.ok,
  );
  return {
    ok,
    hasDrift: !ok,
    syncCommit,
    syncCoveredSha256,
    actualCoveredSha256,
    coveredHashMatched,
    coveredHashMismatch,
    staleSyncCommits,
    staleSyncMismatch,
    effectiveCoveredFiles,
    committedDiff,
    workingDiff,
    cfgValidation,
    skillMismatches,
    sany,
    gitError,
  };
}

function collectDriftErrors(drift) {
  const errs = [];
  if (drift.coveredHashMismatch) errs.push(drift.coveredHashMismatch);
  if (drift.staleSyncMismatch) errs.push(drift.staleSyncMismatch);
  if (drift.gitError) errs.push(`git ancestry/diff check failed: ${drift.gitError}`);
  errs.push(...drift.skillMismatches);
  errs.push(...drift.cfgValidation.errors);
  errs.push(...drift.sany.errors);
  return errs;
}

function printCronLeaseDriftReport(opts = {}) {
  const report = evaluateCronLeaseWatchdogDrift(opts);
  console.log(
    `\n=== CronLeaseWatchdog Drift & Syntax Check (SYNC_COMMIT=${report.syncCommit}, coveredSha256=${report.actualCoveredSha256.slice(0, 12)}, ${report.effectiveCoveredFiles.length} covered files) ===`,
  );
  if (report.coveredHashMismatch) console.error(`[DRIFT] ${report.coveredHashMismatch}`);
  if (report.staleSyncMismatch) console.error(`[DRIFT] ${report.staleSyncMismatch}`);
  if (report.committedDiff) {
    console.error("[DRIFT] Committed changes in covered files since SYNC_COMMIT:");
    console.error(report.committedDiff);
  }
  if (report.workingDiff) {
    console.error("[DRIFT] Uncommitted working-tree changes in covered files:");
    console.error(report.workingDiff);
  }
  for (const e of report.skillMismatches) console.error(`[PARITY] ${e}`);
  for (const e of report.cfgValidation.errors) console.error(`[CONFIG] ${e}`);
  for (const e of report.sany.errors) console.error(`[SANY] ${e}`);
  if (!report.sany.ok && report.sany.output) console.error(report.sany.output);
  if (report.gitError) {
    console.error(`[DRIFT] Unable to verify SYNC_COMMIT ancestry / git diff (${report.gitError}) — failing closed`);
  }
  if (report.ok) {
    console.log("Clean: zero drift in covered files, config/SKILL parity ok, and SANY syntax check passed.");
  }
  return report;
}

export function runCronLeaseWatchdogCheck(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const cfgOnly = Boolean(opts.cfgOnly);
  const driftOnly = Boolean(opts.driftOnly);
  const allowDrift = Boolean(opts.allowDrift);
  const mainOnly = Boolean(opts.mainOnly);
  const bootstrapOnly = Boolean(opts.bootstrapOnly);
  const onlyMutant = opts.onlyMutant ?? null;
  const showTrace = Boolean(opts.showTrace);
  const silent = Boolean(opts.silent);
  const log = (...m) => {
    if (!silent) console.log(...m);
  };
  const logErr = (...m) => {
    if (!silent) console.error(...m);
  };

  if (bootstrapOnly) {
    const toolchain = findToolchain(rootDir);
    if (!toolchain.available) {
      const errMsg = !toolchain.javaBin
        ? "Java >= 11 not found in .tools/formal/jdk, JAVA_HOME, or PATH. Run `npm run formal:dispatch-reship -- --bootstrap-only` first."
        : !toolchain.tlaJar
          ? `Missing ${path.join(rootDir, ".tools/formal/tla2tools.jar")}. Run \`npm run formal:dispatch-reship -- --bootstrap-only\` first.`
          : `tla2tools.jar SHA-256 mismatch (expected ${TLA_SHA256}, actual ${toolchain.jarSha256}).`;
      logErr(`[toolchain] ${errMsg}`);
      return {
        ok: false,
        cfgOnly: false,
        driftOnly: false,
        bootstrapOnly: true,
        drift: null,
        validation: null,
        mainPassed: false,
        main: null,
        mutants: [],
        errors: [errMsg],
      };
    }
    log(`[bootstrap-only] Java: ${toolchain.javaSource}`);
    log(`[bootstrap-only] TLC:  ${TLA_RELEASE_TAG} (sha256:${toolchain.jarSha256.slice(0, 12)}...)`);
    return {
      ok: true,
      cfgOnly: false,
      driftOnly: false,
      bootstrapOnly: true,
      drift: null,
      validation: null,
      mainPassed: false,
      main: null,
      mutants: [],
      errors: [],
    };
  }

  if (driftOnly) {
    const drift = silent ? evaluateCronLeaseWatchdogDrift({ rootDir }) : printCronLeaseDriftReport({ rootDir });
    const driftErrors = collectDriftErrors(drift);
    if (!drift.ok) {
      logErr(
        "\n[FAIL] Formal cron-lease-watchdog drift/syntax check failed. Update formal/cron-lease-watchdog/CronLeaseWatchdog.tla if needed, run `node scripts/formal/check-cron-lease-watchdog.mjs --allow-drift`, and sync SYNC_COMMIT & SYNC_COVERED_SHA256 in both scripts/formal/check-cron-lease-watchdog.mjs and .agents/skills/verify-cron-lease-watchdog-formal/SKILL.md.",
      );
    }
    return {
      ok: drift.ok,
      cfgOnly: false,
      driftOnly: true,
      drift,
      validation: drift.cfgValidation,
      mainPassed: false,
      main: null,
      mutants: [],
      errors: driftErrors,
    };
  }

  const validation = validateCronLeaseWatchdogConfigs(rootDir);
  if (!validation.ok) {
    for (const e of validation.errors) logErr(`[CONFIG] ${e}`);
    return {
      ok: false,
      cfgOnly,
      driftOnly: false,
      drift: null,
      validation,
      mainPassed: false,
      main: null,
      mutants: [],
      errors: [...validation.errors],
    };
  }

  if (cfgOnly) {
    log(
      `[cfg-only] Validated ${SPEC_FILENAME}, ${MAIN_CFG_FILENAME} (${validation.mainInvariants.length} invariants), and ${validation.mutantFiles.length} mutant configs.`,
    );
    return {
      ok: true,
      cfgOnly: true,
      driftOnly: false,
      drift: null,
      validation,
      mainPassed: false,
      main: null,
      mutants: [],
      errors: [],
    };
  }

  const toolchain = findToolchain(rootDir);
  if (!toolchain.available) {
    const errMsg = !toolchain.javaBin
      ? "Java >= 11 not found in .tools/formal/jdk, JAVA_HOME, or PATH. Run `npm run formal:dispatch-reship -- --bootstrap-only` first."
      : !toolchain.tlaJar
        ? `Missing ${path.join(rootDir, ".tools/formal/tla2tools.jar")}. Run \`npm run formal:dispatch-reship -- --bootstrap-only\` first.`
        : `tla2tools.jar SHA-256 mismatch (expected ${TLA_SHA256}, actual ${toolchain.jarSha256}).`;
    logErr(`[toolchain] ${errMsg}`);
    return {
      ok: false,
      cfgOnly: false,
      driftOnly: false,
      drift: null,
      validation,
      mainPassed: false,
      main: null,
      mutants: [],
      errors: [errMsg],
    };
  }

  log(`[toolchain] Java: ${toolchain.javaSource}`);
  log(`[toolchain] TLC:  ${TLA_RELEASE_TAG} (sha256:${toolchain.jarSha256.slice(0, 12)}...)`);

  const drift = silent ? evaluateCronLeaseWatchdogDrift({ rootDir }) : printCronLeaseDriftReport({ rootDir });
  const errors = [];
  if (!drift.sany.ok) {
    return {
      ok: false,
      cfgOnly: false,
      driftOnly: false,
      drift,
      validation,
      mainPassed: false,
      main: null,
      mutants: [],
      errors: [...drift.sany.errors],
    };
  }
  if (!drift.ok) {
    if (allowDrift) {
      logErr("[WARN] --allow-drift active; proceeding with TLC for iterative modeling ONLY (NOT valid for gate pass).");
    } else {
      logErr(
        "[FAIL] Covered source/model drift detected — refusing to exit 0 until CronLeaseWatchdog.tla, SYNC_COMMIT & SYNC_COVERED_SHA256 are reconciled (pass --allow-drift only while editing the model).",
      );
      errors.push(...collectDriftErrors(drift));
    }
  }
  let mainPassed = true;
  let mainResult = null;

  if (!onlyMutant) {
    log(`\n=== Main Model (${MAIN_CFG_FILENAME}) ===`);
    const run = runTlcIsolated(toolchain.javaBin, toolchain.tlaJar, validation.specPath, validation.mainCfgPath, "main");
    const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
    const statsStr = states
      ? `${states.generated} generated, ${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}`
      : `exit=${run.status}`;
    mainPassed = Boolean(modelCompletedOk && !deadlock && !syntaxOrSemanticErr && violatedInvs.length === 0);
    mainResult = {
      passed: mainPassed,
      violatedInvs,
      deadlock,
      syntaxOrSemanticErr,
      modelCompletedOk,
      states,
      elapsed,
      output: run.output,
    };
    if (mainPassed) {
      log(`  [PASS] All ${validation.mainInvariants.length} invariants hold, 0 deadlocks [${statsStr}]`);
    } else {
      const reason = syntaxOrSemanticErr
        ? "TLA+ syntax/semantic error"
        : deadlock
          ? "Deadlock reached"
          : violatedInvs.length > 0
            ? `violated ${violatedInvs.join(", ")}`
            : `unexpected TLC termination (exit=${run.status})`;
      logErr(`  [FAIL] ${MAIN_CFG_FILENAME}: ${reason} [${statsStr}]`);
      if (showTrace || syntaxOrSemanticErr) logErr(run.output);
      errors.push(`Main model failed: ${reason}`);
    }
  }

  const mutantResults = [];
  if (!mainOnly) {
    const targetFiles = onlyMutant
      ? validation.mutantFiles.filter((f) => f === `${onlyMutant}.cfg` || f === onlyMutant)
      : validation.mutantFiles;
    if (onlyMutant && targetFiles.length === 0) {
      const msg = `--mutant '${onlyMutant}' matched 0 mutant configs in ${path.relative(rootDir, validation.mutantsDir)}`;
      logErr(`  [FAIL] ${msg}`);
      errors.push(msg);
    }

    log(`\n=== Mutants (${targetFiles.length}) ===`);
    for (const file of targetFiles) {
      const name = file.replace(/\.cfg$/, "");
      const cfgPath = path.join(validation.mutantsDir, file);
      const mutantTlaPath = path.join(validation.mutantsDir, `${name}.tla`);
      const expected = MUTANT_EXPECTATIONS[name] ?? [];
      const run = runTlcIsolated(
        toolchain.javaBin,
        toolchain.tlaJar,
        validation.specPath,
        cfgPath,
        `mutant-${name}`,
        fs.existsSync(mutantTlaPath) ? mutantTlaPath : null,
      );
      const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
      const statsStr = states ? `${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}` : `exit=${run.status}`;

      const caught =
        !syntaxOrSemanticErr
        && !deadlock
        && violatedInvs.length > 0
        && (expected.length === 0 || violatedInvs.some((v) => expected.includes(v)));

      mutantResults.push({
        name,
        passed: caught,
        violatedInvs,
        expected,
        deadlock,
        syntaxOrSemanticErr,
        modelCompletedOk,
        states,
        elapsed,
        output: run.output,
      });

      if (caught) {
        log(`  [PASS] ${name}: caught (${violatedInvs.join(", ")}) [${statsStr}]`);
      } else {
        const reason = syntaxOrSemanticErr
          ? "TLA+ syntax/semantic error"
          : deadlock
            ? "Deadlock reached instead of expected invariant"
            : violatedInvs.length > 0
              ? `violated ${violatedInvs.join(", ")} (expected ${expected.join("|")})`
              : modelCompletedOk
                ? "NOT CAUGHT (model passed!)"
                : `unexpected TLC termination (exit=${run.status})`;
        logErr(`  [FAIL] ${name}: ${reason} [${statsStr}]`);
        if (showTrace || syntaxOrSemanticErr) logErr(run.output);
        errors.push(`Mutant ${name} failed: ${reason}`);
      }
    }
  }

  const modelOk = (onlyMutant ? true : mainPassed) && mutantResults.every((m) => m.passed);
  if (modelOk) {
    log(`\n[formal] TLC verified covered files SHA-256: ${drift.actualCoveredSha256}`);
  }
  const ok = errors.length === 0 && modelOk;
  return {
    ok,
    cfgOnly: false,
    driftOnly: false,
    drift,
    validation,
    mainPassed,
    main: mainResult,
    mutants: mutantResults,
    errors,
  };
}

function parseCliArgs(argv) {
  const args = new Set(argv);
  const mutantIdx = argv.indexOf("--mutant");
  return {
    cfgOnly: args.has("--cfg-only"),
    driftOnly: args.has("--drift-only"),
    allowDrift: args.has("--allow-drift"),
    mainOnly: args.has("--main-only"),
    bootstrapOnly: args.has("--bootstrap-only"),
    showTrace: args.has("--trace"),
    onlyMutant: mutantIdx >= 0 ? argv[mutantIdx + 1] ?? null : null,
  };
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const cli = parseCliArgs(process.argv.slice(2));
  const result = runCronLeaseWatchdogCheck(cli);
  process.exit(result.ok ? 0 : 1);
}

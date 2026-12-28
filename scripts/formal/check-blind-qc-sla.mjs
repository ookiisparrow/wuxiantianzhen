#!/usr/bin/env node
/**
 * Formal verification runner for:
 *   Blind finished-photo QC review x self-review guard x SLA alert-only sweep
 *   x photoReview CAS lock x concurrent package cancellation
 *   (formal/blind-qc-sla/BlindQcSla.tla)
 *
 * Usage:
 *   node scripts/formal/check-blind-qc-sla.mjs [--bootstrap-only] [--drift-only] [--allow-drift] [--cfg-only] [--main-only] [--mutant <name>] [--trace]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { scanJsTsModuleSpecifiers } from "../audit/js-lexer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_REL_DIR = "formal/blind-qc-sla";
const SPEC_FILENAME = "BlindQcSla.tla";
const MAIN_CFG_FILENAME = "BlindQcSla.cfg";
const JDK_VERSION_TAG = "jdk-21.0.5+11";
const TLA_RELEASE_TAG = "v1.7.4";
const TLA_DOWNLOAD_URL = `https://github.com/tlaplus/tlaplus/releases/download/${TLA_RELEASE_TAG}/tla2tools.jar`;
const TLA_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

// Keep SYNC_COMMIT, SYNC_COVERED_SHA256, and COVERED_FILES in sync with .agents/skills/verify-blind-qc-sla-formal/SKILL.md
export const SYNC_COMMIT = "685dce1";
export const SYNC_COVERED_SHA256 = "55b925f4faf2099a9938e546ade7d966c868559cf174fd8e7e9edbbd596e0739";
export const COVERED_FILES = Object.freeze([
  "packages/cloud/src/services/fulfillment/photoReviewOps.ts",
  "packages/cloud/src/services/fulfillment.ts",
  "packages/cloud/src/kit/orderLifecycle.ts",
  "formal/blind-qc-sla/BlindQcSla.tla",
  "formal/blind-qc-sla/BlindQcSla.cfg",
  "formal/blind-qc-sla/mutants/allow_self_review.cfg",
  "formal/blind-qc-sla/mutants/cancelled_pkg_to_ready_to_ship.cfg",
  "formal/blind-qc-sla/mutants/drop_photo_review_cas.cfg",
  "formal/blind-qc-sla/mutants/sla_timeout_auto_approves.cfg",
]);

export const REQUIRED_MAIN_INVARIANTS = Object.freeze([
  "TypeOK",
  "SingleFinalDecisionPerReview",
  "NoSelfReviewEverDecides",
  "SlaTimeoutNeverAutoApproves",
  "CancelledPackageNeverEntersReadyToShip",
]);

export const MUTANT_EXPECTATIONS = Object.freeze({
  allow_self_review: ["NoSelfReviewEverDecides"],
  sla_timeout_auto_approves: ["SlaTimeoutNeverAutoApproves"],
  drop_photo_review_cas: ["SingleFinalDecisionPerReview"],
  cancelled_pkg_to_ready_to_ship: ["CancelledPackageNeverEntersReadyToShip"],
});

const TRANSITIVE_COVERED_PREFIXES = Object.freeze([
  "packages/cloud/src/",
  "packages/shared/src/",
]);

const UNRELATED_HUB_IMPORTS = new Set([
  "packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts",
  "packages/cloud/src/services/fulfillment/pickupOps.ts",
  "packages/cloud/src/services/fulfillment/sharedHelpers.ts",
  "packages/cloud/src/ports/wxpay.ts",
  "packages/cloud/src/ports/kuaidi100.ts",
  "packages/cloud/src/ports/wechat.ts",
  "packages/cloud/src/ports/http.ts",
  "packages/cloud/src/ports/index.ts",
  "packages/cloud/src/ports/webhooks.ts",
  "packages/cloud/src/kit/address.ts",
  "packages/cloud/src/kit/capacity.ts",
  "packages/cloud/src/kit/concurrency.ts",
  "packages/cloud/src/kit/config.ts",
  "packages/cloud/src/kit/crypto.ts",
  "packages/cloud/src/kit/doudian.ts",
  "packages/cloud/src/kit/ids.ts",
  "packages/cloud/src/kit/ledger.ts",
  "packages/cloud/src/kit/parse.ts",
  "packages/cloud/src/kit/queue.ts",
  "packages/cloud/src/kit/resilience.ts",
  "packages/cloud/src/kit/speed.ts",
  "packages/cloud/src/kit/stockLock.ts",
  "packages/cloud/src/kit/worldInvariants.ts",
  "packages/shared/src/regions.ts",
  "packages/shared/src/money.ts",
  "packages/shared/src/errors.ts",
  "packages/shared/src/ids.ts",
  "packages/shared/src/cst.ts",
  "packages/shared/src/businessClock.ts",
  "packages/shared/src/collections.ts",
  "packages/shared/src/clientPrimitives.ts",
  "packages/shared/src/capacity.ts",
  "packages/shared/src/channelPort.ts",
  "packages/shared/src/crochetValidator.ts",
  "packages/shared/src/envStage.ts",
  "packages/shared/src/indexes.ts",
  "packages/shared/src/outcome.ts",
  "packages/shared/src/packageInvariants.ts",
  "packages/shared/src/patternComposer.ts",
  "packages/shared/src/shippingSchedule.ts",
  "packages/shared/src/stateWatch.ts",
  "packages/shared/src/doudian/alertWebhook.ts",
  "packages/shared/src/doudian/autonomy.ts",
  "packages/shared/src/doudian/bizCode.ts",
  "packages/shared/src/doudian/csvParsers.ts",
  "packages/shared/src/doudian/endpoints.ts",
  "packages/shared/src/doudian/extractors.ts",
  "packages/shared/src/doudian/faultClassifier.ts",
  "packages/shared/src/doudian/orderIdentity.ts",
  "packages/shared/src/doudian/packageAftersale.ts",
  "packages/shared/src/doudian/riskTokens.ts",
  "packages/shared/src/doudian/rulesCore.ts",
  "packages/shared/src/doudian/types.ts",
  "packages/shared/src/doudian/urls.ts",
  "packages/shared/src/contracts/cloudContracts.ts",
  "packages/shared/src/contracts/adminContracts.ts",
  "packages/shared/src/contracts/buyerContracts.ts",
  "packages/shared/src/contracts/metaContracts.ts",
  "packages/shared/src/contracts/sharedContractTypes.ts",
  "packages/shared/src/contracts/weaverContracts.ts",
]);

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
  return major === 1 && m[2] ? Number(m[2]) : (Number.isFinite(major) ? major : null);
}

function findJavaInDir(dir) {
  if (!fs.existsSync(dir)) return null;
  const exe = process.platform === "win32" ? "java.exe" : "java";
  for (const c of [path.join(dir, "bin", exe), path.join(dir, "Contents/Home/bin/java")]) {
    if (fs.existsSync(c)) return c;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const rel of [path.join("bin", exe), "Contents/Home/bin/java"]) {
      const p = path.join(dir, entry.name, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

function candidateToolsDirs(rootDir) {
  const dirs = [path.join(rootDir, ".tools/formal")];
  try {
    const commonGit = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (commonGit) {
      const commonRoot = path.resolve(rootDir, commonGit, "..");
      const fallback = path.join(commonRoot, ".tools/formal");
      if (!dirs.includes(fallback)) dirs.push(fallback);
    }
  } catch { /* non-git temp dir in unit tests */ }
  return dirs;
}

export function findToolchain(rootDir = ROOT) {
  let javaBin = null, javaSource = null, tlaJar = null, jarSha256 = null, jarValid = false;
  for (const toolsDir of candidateToolsDirs(rootDir)) {
    const relLabel = toolsDir === path.join(rootDir, ".tools/formal") ? ".tools/formal" : "main worktree .tools/formal";
    if (!javaBin) {
      const localJava = findJavaInDir(path.join(toolsDir, "jdk"));
      const localVer = localJava ? parseJavaMajorVersion(localJava) : null;
      if (localJava && localVer !== null && localVer >= 11) {
        javaBin = localJava;
        javaSource = `${relLabel}/jdk (JDK ${localVer})`;
      }
    }
    if (!jarValid) {
      const jar = path.join(toolsDir, "tla2tools.jar");
      if (fs.existsSync(jar) && fs.statSync(jar).isFile()) {
        const hash = sha256File(jar);
        if (!tlaJar) { tlaJar = jar; jarSha256 = hash; }
        if (hash === TLA_SHA256) { tlaJar = jar; jarSha256 = hash; jarValid = true; }
      }
    }
  }
  if (!javaBin && process.env.JAVA_HOME) {
    const envJava = findJavaInDir(process.env.JAVA_HOME);
    const envVer = envJava ? parseJavaMajorVersion(envJava) : null;
    if (envJava && envVer !== null && envVer >= 11) { javaBin = envJava; javaSource = `JAVA_HOME (JDK ${envVer})`; }
  }
  if (!javaBin) {
    const pathVer = parseJavaMajorVersion("java");
    if (pathVer !== null && pathVer >= 11) { javaBin = "java"; javaSource = `PATH (JDK ${pathVer})`; }
  }
  return { available: Boolean(javaBin && jarValid), javaBin, javaSource, tlaJar, jarSha256, jarValid };
}

async function downloadFile(url, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp-${process.pid}`;
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}) for ${url}`);
  try {
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpPath));
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    throw err;
  }
}

function mapAdoptiumPlatform() {
  const adoptOs = { darwin: "mac", linux: "linux", win32: "windows" }[process.platform];
  const adoptArch = { arm64: "aarch64", x64: "x64" }[process.arch];
  if (!adoptOs || !adoptArch) throw new Error(`Unsupported platform/arch: ${process.platform}/${process.arch}`);
  return { adoptOs, adoptArch };
}

async function bootstrapToolchain(rootDir = ROOT) {
  const toolsDir = path.join(rootDir, ".tools/formal");
  const jdkDir = path.join(toolsDir, "jdk");
  const tlaJar = path.join(toolsDir, "tla2tools.jar");
  const existing = findToolchain(rootDir);
  let javaSource = existing.javaSource;
  if (!existing.javaBin) {
    const { adoptOs, adoptArch } = mapAdoptiumPlatform();
    const ext = adoptOs === "windows" ? "zip" : "tar.gz";
    const url = `https://api.adoptium.net/v3/binary/version/${encodeURIComponent(JDK_VERSION_TAG)}/${adoptOs}/${adoptArch}/jdk/hotspot/normal/eclipse`;
    const archivePath = path.join(toolsDir, `temurin-${JDK_VERSION_TAG}-${adoptOs}-${adoptArch}.${ext}`);
    console.log(`[bootstrap] Downloading pinned Temurin ${JDK_VERSION_TAG} (${adoptOs}/${adoptArch})...`);
    await downloadFile(url, archivePath);
    fs.rmSync(jdkDir, { recursive: true, force: true });
    fs.mkdirSync(jdkDir, { recursive: true });
    if (ext === "tar.gz") execFileSync("tar", ["-xzf", archivePath, "-C", jdkDir], { stdio: "inherit" });
    else execFileSync("unzip", ["-q", archivePath, "-d", jdkDir], { stdio: "inherit" });
    fs.unlinkSync(archivePath);
    const extracted = findJavaInDir(jdkDir);
    const ver = extracted ? parseJavaMajorVersion(extracted) : null;
    if (!extracted || ver === null || ver < 11) throw new Error(`Downloaded JDK in ${jdkDir} failed version check`);
    javaSource = `.tools/formal/jdk (${JDK_VERSION_TAG}, JDK ${ver})`;
  }
  let targetJar = existing.jarValid ? existing.tlaJar : tlaJar;
  if (!existing.jarValid && !fs.existsSync(tlaJar)) {
    console.log(`[bootstrap] Downloading pinned tla2tools.jar (${TLA_RELEASE_TAG})...`);
    await downloadFile(TLA_DOWNLOAD_URL, tlaJar);
    targetJar = tlaJar;
  }
  const actualHash = sha256File(targetJar);
  if (actualHash !== TLA_SHA256) throw new Error(`tla2tools.jar SHA-256 mismatch (expected ${TLA_SHA256}, actual ${actualHash})`);
  console.log(`[toolchain] Java: ${javaSource}\n[toolchain] TLC:  ${TLA_RELEASE_TAG} (sha256:${actualHash.slice(0, 12)}...)\n[bootstrap] Toolchain ready.`);
}

export function readInvariantsFromCfg(cfgPath) {
  if (!fs.existsSync(cfgPath)) return [];
  const raw = stripTlaComments(fs.readFileSync(cfgPath, "utf8"));
  const invs = [];
  let inBlock = false;
  const SECTION_RE = /^\s*(?:SPECIFICATION|INIT|NEXT|CONSTANTS?|PROPERTIES|PROPERTY|SYMMETRY|VIEW|CONSTRAINTS?|ACTION_CONSTRAINTS?|CHECK_DEADLOCK|POSTCONDITION|ALIAS|INVARIANT|INVARIANTS)\b/;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const singleM = trimmed.match(/^INVARIANT\s+(\w+)/);
    if (singleM) { invs.push(singleM[1]); inBlock = false; continue; }
    const blockM = trimmed.match(/^INVARIANTS(?:\s+(.*))?$/);
    if (blockM) {
      inBlock = true;
      for (const tok of (blockM[1] ?? "").trim().split(/\s+/)) if (/^\w+$/.test(tok)) invs.push(tok);
      continue;
    }
    if (SECTION_RE.test(trimmed)) { inBlock = false; continue; }
    if (inBlock) for (const tok of trimmed.split(/\s+/)) if (/^\w+$/.test(tok)) invs.push(tok);
  }
  return [...new Set(invs)];
}

export function validateBlindQcSlaConfigs(rootDir = ROOT) {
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
    if (mainInvariants.length === 0) errors.push(`${MAIN_CFG_FILENAME} declares 0 invariants — refusing silent pass`);
    for (const req of REQUIRED_MAIN_INVARIANTS) {
      if (!mainInvariants.includes(req)) errors.push(`${MAIN_CFG_FILENAME} missing required invariant '${req}' (found: [${mainInvariants.join(", ")}])`);
    }
  }
  let mutantFiles = [];
  if (!fs.existsSync(mutantsDir) || !fs.statSync(mutantsDir).isDirectory()) {
    errors.push(`Missing mutants directory: ${path.relative(rootDir, mutantsDir)}`);
  } else {
    mutantFiles = fs.readdirSync(mutantsDir).filter((f) => f.endsWith(".cfg")).sort();
    const presentNames = new Set(mutantFiles.map((f) => f.replace(/\.cfg$/, "")));
    for (const [expectedName, expectedInvs] of Object.entries(MUTANT_EXPECTATIONS)) {
      if (!presentNames.has(expectedName)) {
        errors.push(`Missing required mutant config '${expectedName}.cfg' in ${path.relative(rootDir, mutantsDir)}`);
        continue;
      }
      const mutantTla = path.join(mutantsDir, `${expectedName}.tla`);
      if (fs.existsSync(mutantTla) && !/^={4,}[ \t]*$/m.test(fs.readFileSync(mutantTla, "utf8"))) {
        errors.push(`Mutant spec '${expectedName}.tla' missing closing ==== module delimiter`);
      }
      const mutantInvs = readInvariantsFromCfg(path.join(mutantsDir, `${expectedName}.cfg`));
      for (const inv of expectedInvs) {
        if (!mutantInvs.includes(inv)) errors.push(`Mutant config '${expectedName}.cfg' missing expected invariant '${inv}'`);
      }
    }
    if (mutantFiles.length === 0) errors.push(`No mutant .cfg files found in ${path.relative(rootDir, mutantsDir)}`);
  }
  return { ok: errors.length === 0, errors, specPath, mainCfgPath, mutantsDir, mainInvariants, mutantFiles };
}

function parseTlcOutput(output) {
  const violatedInvs = [...output.matchAll(/Error:\s+Invariant\s+(\w+)\s+is\s+violated\./g)].map((m) => m[1]);
  const deadlock = /Error:\s+Deadlock reached\./.test(output);
  const syntaxOrSemanticErr = /Semantic errors:|Lexical error|Was expecting|Parsing or semantic analysis failed|Exception in thread|TLC threw an unexpected exception/i.test(output);
  const modelCompletedOk = /Model checking completed\. No error has been found\./.test(output);
  const statesMatch = output.match(/(\d+)\s+states generated,\s+(\d+)\s+distinct states found/);
  const states = statesMatch ? { generated: Number(statesMatch[1]), distinct: Number(statesMatch[2]) } : null;
  const elapsedMatch = output.match(/Finished in\s+(.+?)\s+at/);
  return { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed: elapsedMatch ? elapsedMatch[1] : null };
}

function runTlcIsolated(javaBin, tlaJar, specPath, cfgPath, label, mutantTlaPath = null) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-tlc-${label}-`));
  try {
    const tmpCfg = path.join(workDir, "run.cfg");
    const metaDir = path.join(workDir, "meta");
    fs.copyFileSync(specPath, path.join(workDir, SPEC_FILENAME));
    let runSpecName = SPEC_FILENAME;
    if (mutantTlaPath && fs.existsSync(mutantTlaPath)) {
      runSpecName = path.basename(mutantTlaPath);
      fs.copyFileSync(mutantTlaPath, path.join(workDir, runSpecName));
    }
    fs.copyFileSync(cfgPath, tmpCfg);
    fs.mkdirSync(metaDir, { recursive: true });
    const res = spawnSync(
      javaBin,
      ["-XX:+UseParallelGC", "-cp", tlaJar, "tlc2.TLC", "-workers", "auto", "-cleanup", "-metadir", metaDir, "-config", "run.cfg", runSpecName],
      { cwd: workDir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 120_000 },
    );
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    return { status: res.status, output, parsed: parseTlcOutput(output) };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function resolveLocalModule(rootDir, fromAbs, spec) {
  const base = spec === "@wxtz/shared" ? path.join(rootDir, "packages/shared/src/index.ts")
    : spec.startsWith("@wxtz/shared/") ? path.join(rootDir, "packages/shared/src", spec.slice("@wxtz/shared/".length))
    : path.resolve(path.dirname(fromAbs), spec);
  const candidates = [base];
  if (/\.[cm]?js$/.test(base)) {
    candidates.push(base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"), base.replace(/\.mjs$/, ".mts"), base.replace(/\.cjs$/, ".cts"));
  }
  candidates.push(`${base}.ts`, `${base}.mts`, `${base}.cts`, `${base}.js`, `${base}.mjs`, `${base}.cjs`, path.join(base, "index.ts"), path.join(base, "index.mts"), path.join(base, "index.js"));
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

export function collectEffectiveBlindQcSlaCoveredFiles(rootDir = ROOT, rootFiles = COVERED_FILES) {
  const seen = new Set(rootFiles);
  const queue = [...rootFiles];
  const mutantsDir = path.join(rootDir, MODEL_REL_DIR, "mutants");
  if (fs.existsSync(mutantsDir)) {
    for (const f of fs.readdirSync(mutantsDir).sort()) {
      if (f.endsWith(".cfg") || f.endsWith(".tla")) seen.add(`${MODEL_REL_DIR}/mutants/${f}`);
    }
  }
  while (queue.length > 0) {
    const rel = queue.shift();
    if (!/\.(?:[cm]?[tj]s|[tj]sx)$/.test(rel)) continue;
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const { specifiers } = scanJsTsModuleSpecifiers(fs.readFileSync(abs, "utf8"), {
      includeRequire: true,
      includeTypeOnly: true,
    });
    for (const s of specifiers) {
      const spec = s.cleanSpec;
      if (!spec.startsWith("./") && !spec.startsWith("../") && spec !== "@wxtz/shared" && !spec.startsWith("@wxtz/shared/")) {
        continue;
      }
      const resolved = resolveLocalModule(rootDir, abs, spec);
      if (!resolved) continue;
      const targetRel = path.relative(rootDir, resolved).replace(/\\/g, "/");
      if (seen.has(targetRel) || targetRel.includes("/__tests__/") || targetRel.includes("/__repro__/")) continue;
      if (UNRELATED_HUB_IMPORTS.has(targetRel)) continue;
      if (TRANSITIVE_COVERED_PREFIXES.some((prefix) => targetRel.startsWith(prefix))) {
        seen.add(targetRel);
        queue.push(targetRel);
      }
    }
  }
  return [...seen].sort();
}

export function computeCoveredFilesHash(rootDir = ROOT, effectiveCoveredFiles = collectEffectiveBlindQcSlaCoveredFiles(rootDir)) {
  const hash = crypto.createHash("sha256");
  for (const rel of [...effectiveCoveredFiles].sort()) {
    const abs = path.join(rootDir, rel);
    hash.update(fs.existsSync(abs) && fs.statSync(abs).isFile() ? `${rel}\0${sha256File(abs)}\n` : `${rel}\0MISSING\n`);
  }
  return hash.digest("hex");
}

export function runSanySyntaxCheck(rootDir = ROOT, opts = {}) {
  const specPath = opts.specPath ?? path.join(rootDir, MODEL_REL_DIR, SPEC_FILENAME);
  if (!fs.existsSync(specPath) || !fs.statSync(specPath).isFile()) {
    return { ok: false, skipped: false, errors: [`Missing TLA+ spec: ${path.relative(rootDir, specPath)}`], output: "" };
  }
  const specLines = fs.readFileSync(specPath, "utf8").split(/\r?\n/);
  let closingIdx = -1;
  for (let i = specLines.length - 1; i >= 0; i -= 1) {
    if (/^={4,}[ \t]*$/.test(specLines[i] ?? "")) { closingIdx = i; break; }
  }
  if (closingIdx < 0) return { ok: false, skipped: false, errors: [`${SPEC_FILENAME} missing closing ==== module delimiter`], output: "" };
  const trailing = specLines.slice(closingIdx + 1).join("\n").trim();
  if (trailing.length > 0) return { ok: false, skipped: false, errors: [`${SPEC_FILENAME} contains trailing content after closing ====: ${trailing.slice(0, 80)}`], output: "" };
  const toolchain = findToolchain(opts.toolchainRootDir ?? rootDir);
  if (!toolchain.available || !toolchain.javaBin || !toolchain.tlaJar) {
    return { ok: false, skipped: false, errors: ["Formal TLA+ toolchain (.tools/formal/tla2tools.jar + Java >= 11) unavailable for SANY syntax check"], output: "" };
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-sany-qc-"));
  try {
    fs.copyFileSync(specPath, path.join(workDir, SPEC_FILENAME));
    const res = spawnSync(toolchain.javaBin, ["-cp", toolchain.tlaJar, "tla2sany.SANY", SPEC_FILENAME], { cwd: workDir, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 30_000 });
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const errors = [];
    if (res.status !== 0) errors.push(`SANY exited with status ${res.status}`);
    if (/(?:Semantic errors:|Fatal errors|Lexical error|Was expecting|Parsing or semantic analysis failed|\*\*\*\s*Errors:|Exception in thread|Aborted)/i.test(output)) {
      errors.push(`SANY reported TLA+ syntax/semantic error in ${SPEC_FILENAME}`);
    }
    if (!/Semantic processing of module BlindQcSla/.test(output)) {
      errors.push("SANY did not complete semantic processing of module BlindQcSla");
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
  const skillRel = ".agents/skills/verify-blind-qc-sla-formal/SKILL.md";
  const skillPath = path.join(rootDir, skillRel);
  if (!fs.existsSync(skillPath)) return [`Missing ${skillRel}`];
  const src = fs.readFileSync(skillPath, "utf8");
  const errors = [];
  const m = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COMMIT\*\*[:：]\s*`([0-9a-f]{7,40})`/m);
  if (!m) {
    errors.push(`Could not parse anchored \`- **SYNC_COMMIT**：\\\`<hash>\\\`\` from ${skillRel}`);
  } else if (opts.skipGit) {
    if (m[1] !== syncCommit) errors.push(`SYNC_COMMIT mismatch: check-blind-qc-sla.mjs="${syncCommit}" vs SKILL.md="${m[1]}"`);
  } else {
    try {
      const a = execFileSync("git", ["rev-parse", "--verify", `${syncCommit}^{commit}`], { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      const b = execFileSync("git", ["rev-parse", "--verify", `${m[1]}^{commit}`], { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      if (a !== b) errors.push(`SYNC_COMMIT mismatch: check-blind-qc-sla.mjs="${syncCommit}" vs SKILL.md="${m[1]}"`);
    } catch (err) {
      errors.push(`SYNC_COMMIT git resolution failed (script="${syncCommit}", SKILL.md="${m[1]}"): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : SYNC_COVERED_SHA256;
  if (typeof syncCoveredSha256 !== "string" || !/^[0-9a-f]{64}$/.test(syncCoveredSha256)) {
    errors.push(`SYNC_COVERED_SHA256 is missing or invalid ("${String(syncCoveredSha256 ?? "")}") — refusing fail-open`);
  } else {
    const hm = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COVERED_SHA256\*\*[:：]\s*`([0-9a-f]{64})`/m);
    if (!hm) errors.push(`Could not parse anchored \`- **SYNC_COVERED_SHA256**：\\\`<sha256>\\\`\` from ${skillRel}`);
    else if (hm[1] !== syncCoveredSha256) errors.push(`SYNC_COVERED_SHA256 mismatch: check-blind-qc-sla.mjs="${syncCoveredSha256.slice(0, 12)}" vs SKILL.md="${hm[1].slice(0, 12)}"`);
  }
  for (const rel of opts.coveredFiles ?? COVERED_FILES) {
    if (!src.includes(`\`${rel}\``)) errors.push(`COVERED_FILES entry missing from ${skillRel}: \`${rel}\``);
  }
  return errors;
}

export function evaluateBlindQcSlaDrift(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const syncCommit = opts.syncCommit ?? SYNC_COMMIT;
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : SYNC_COVERED_SHA256;
  const rootFiles = opts.coveredFiles ?? COVERED_FILES;
  const effectiveCoveredFiles = collectEffectiveBlindQcSlaCoveredFiles(rootDir, rootFiles);
  const actualCoveredSha256 = computeCoveredFilesHash(rootDir, effectiveCoveredFiles);
  const coveredHashMatched = Boolean(syncCoveredSha256) && actualCoveredSha256 === syncCoveredSha256;
  const cfgValidation = validateBlindQcSlaConfigs(rootDir);
  const skillMismatches = checkSkillSyncParity(rootDir, syncCommit, { skipGit: opts.skipGit, syncCoveredSha256, coveredFiles: rootFiles });
  const sany = opts.skipSany ? { ok: true, skipped: true, errors: [], output: "" } : runSanySyntaxCheck(rootDir, { specPath: cfgValidation.specPath, toolchainRootDir: opts.toolchainRootDir });
  let committedDiff = "", workingDiff = "", staleSyncCommits = [], gitError = null;
  if (!opts.skipGit) {
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", syncCommit, "HEAD"], { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      committedDiff = execFileSync("git", ["diff", "--stat", `${syncCommit}..HEAD`, "--", ...effectiveCoveredFiles], { cwd: rootDir, encoding: "utf8" }).trim();
      workingDiff = execFileSync("git", ["status", "--short", "--", ...effectiveCoveredFiles], { cwd: rootDir, encoding: "utf8" }).trim();
      const sourceCoveredFiles = filterSourceCoveredFiles(effectiveCoveredFiles);
      if (sourceCoveredFiles.length > 0) {
        const revListOut = execFileSync("git", ["rev-list", "--oneline", `${syncCommit}..HEAD`, "--", ...sourceCoveredFiles], { cwd: rootDir, encoding: "utf8" }).trim();
        staleSyncCommits = revListOut ? revListOut.split(/\r?\n/).filter(Boolean) : [];
      }
    } catch (err) {
      gitError = err instanceof Error ? err.message : String(err);
    }
  }
  const coveredHashMismatch = coveredHashMatched ? null : `Covered files SHA-256 mismatch: expected="${String(syncCoveredSha256).slice(0, 12)}" vs actual="${actualCoveredSha256.slice(0, 12)}"`;
  const staleSyncMismatch = staleSyncCommits.length === 0 ? null : `SYNC_COMMIT ${syncCommit} is stale: ${staleSyncCommits.length} commit(s) modified covered source files since SYNC_COMMIT (${staleSyncCommits.join("; ")})`;
  const ok = Boolean(coveredHashMatched && staleSyncCommits.length === 0 && !gitError && cfgValidation.ok && skillMismatches.length === 0 && sany.ok);
  return { ok, hasDrift: !ok, syncCommit, syncCoveredSha256, actualCoveredSha256, coveredHashMatched, coveredHashMismatch, staleSyncCommits, staleSyncMismatch, effectiveCoveredFiles, committedDiff, workingDiff, cfgValidation, skillMismatches, sany, gitError };
}

function collectDriftErrors(drift) {
  const errs = [];
  if (drift.coveredHashMismatch) errs.push(drift.coveredHashMismatch);
  if (drift.staleSyncMismatch) errs.push(drift.staleSyncMismatch);
  if (drift.gitError) errs.push(`git ancestry/diff check failed: ${drift.gitError}`);
  errs.push(...drift.skillMismatches, ...drift.cfgValidation.errors, ...drift.sany.errors);
  return errs;
}

function printDriftReport(opts = {}) {
  const report = evaluateBlindQcSlaDrift(opts);
  console.log(`\n=== BlindQcSla Drift & Syntax Check (SYNC_COMMIT=${report.syncCommit}, coveredSha256=${report.actualCoveredSha256.slice(0, 12)}, ${report.effectiveCoveredFiles.length} covered files) ===`);
  if (report.coveredHashMismatch) console.error(`[DRIFT] ${report.coveredHashMismatch}`);
  if (report.staleSyncMismatch) console.error(`[DRIFT] ${report.staleSyncMismatch}`);
  if (report.committedDiff) console.error(`[DRIFT] Committed changes since SYNC_COMMIT:\n${report.committedDiff}`);
  if (report.workingDiff) console.error(`[DRIFT] Uncommitted working-tree changes:\n${report.workingDiff}`);
  for (const e of report.skillMismatches) console.error(`[PARITY] ${e}`);
  for (const e of report.cfgValidation.errors) console.error(`[CONFIG] ${e}`);
  for (const e of report.sany.errors) console.error(`[SANY] ${e}`);
  if (!report.sany.ok && report.sany.output) console.error(report.sany.output);
  if (report.gitError) console.error(`[DRIFT] Unable to verify SYNC_COMMIT ancestry / git diff (${report.gitError}) — failing closed`);
  if (report.ok) console.log("Clean: zero drift in covered files, config/SKILL parity ok, and SANY syntax check passed.");
  return report;
}

export function runBlindQcSlaCheck(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const { cfgOnly, driftOnly, allowDrift, mainOnly, showTrace, silent } = Object.assign({ cfgOnly: false, driftOnly: false, allowDrift: false, mainOnly: false, showTrace: false, silent: false }, opts);
  const onlyMutant = opts.onlyMutant ?? null;
  const log = (...m) => { if (!silent) console.log(...m); };
  const logErr = (...m) => { if (!silent) console.error(...m); };
  if (driftOnly) {
    const drift = silent ? evaluateBlindQcSlaDrift({ rootDir }) : printDriftReport({ rootDir });
    const driftErrors = collectDriftErrors(drift);
    if (!drift.ok) logErr("\n[FAIL] Formal blind-qc-sla drift/syntax check failed.");
    return { ok: drift.ok, cfgOnly: false, driftOnly: true, drift, validation: drift.cfgValidation, mainPassed: false, main: null, mutants: [], errors: driftErrors };
  }
  const validation = validateBlindQcSlaConfigs(rootDir);
  if (!validation.ok) {
    for (const e of validation.errors) logErr(`[CONFIG] ${e}`);
    return { ok: false, cfgOnly, driftOnly: false, drift: null, validation, mainPassed: false, main: null, mutants: [], errors: [...validation.errors] };
  }
  if (cfgOnly) {
    log(`[cfg-only] Validated ${SPEC_FILENAME}, ${MAIN_CFG_FILENAME} (${validation.mainInvariants.length} invariants), and ${validation.mutantFiles.length} mutant configs.`);
    return { ok: true, cfgOnly: true, driftOnly: false, drift: null, validation, mainPassed: false, main: null, mutants: [], errors: [] };
  }
  const toolchain = findToolchain(rootDir);
  if (!toolchain.available) {
    const errMsg = !toolchain.javaBin
      ? "Java >= 11 not found. Run `node scripts/formal/check-blind-qc-sla.mjs --bootstrap-only` first."
      : !toolchain.tlaJar ? `Missing ${path.join(rootDir, ".tools/formal/tla2tools.jar")}. Run --bootstrap-only first.`
      : `tla2tools.jar SHA-256 mismatch (expected ${TLA_SHA256}, actual ${toolchain.jarSha256}).`;
    logErr(`[toolchain] ${errMsg}`);
    return { ok: false, cfgOnly: false, driftOnly: false, drift: null, validation, mainPassed: false, main: null, mutants: [], errors: [errMsg] };
  }
  log(`[toolchain] Java: ${toolchain.javaSource}\n[toolchain] TLC:  ${TLA_RELEASE_TAG} (sha256:${toolchain.jarSha256.slice(0, 12)}...)`);
  const drift = silent ? evaluateBlindQcSlaDrift({ rootDir }) : printDriftReport({ rootDir });
  const errors = [];
  if (!drift.sany.ok) return { ok: false, cfgOnly: false, driftOnly: false, drift, validation, mainPassed: false, main: null, mutants: [], errors: [...drift.sany.errors] };
  if (!drift.ok) {
    if (allowDrift) logErr("[WARN] --allow-drift active; proceeding with TLC for iterative modeling ONLY (NOT valid for gate pass).");
    else { logErr("[FAIL] Covered source/model drift detected."); errors.push(...collectDriftErrors(drift)); }
  }
  let mainPassed = true, mainResult = null;
  if (!onlyMutant) {
    log(`\n=== Main Model (${MAIN_CFG_FILENAME}) ===`);
    const run = runTlcIsolated(toolchain.javaBin, toolchain.tlaJar, validation.specPath, validation.mainCfgPath, "qc-main");
    const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
    const statsStr = states ? `${states.generated} generated, ${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}` : `exit=${run.status}`;
    mainPassed = Boolean(modelCompletedOk && !deadlock && !syntaxOrSemanticErr && violatedInvs.length === 0);
    mainResult = { passed: mainPassed, violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed, output: run.output };
    if (mainPassed) log(`  [PASS] All ${validation.mainInvariants.length} invariants hold, 0 deadlocks [${statsStr}]`);
    else {
      const reason = syntaxOrSemanticErr ? "TLA+ syntax/semantic error" : deadlock ? "Deadlock reached" : violatedInvs.length > 0 ? `violated ${violatedInvs.join(", ")}` : `unexpected TLC termination (exit=${run.status})`;
      logErr(`  [FAIL] ${MAIN_CFG_FILENAME}: ${reason} [${statsStr}]`);
      if (showTrace || syntaxOrSemanticErr) logErr(run.output);
      errors.push(`Main model failed: ${reason}`);
    }
  }
  const mutantResults = [];
  if (!mainOnly) {
    const targetFiles = onlyMutant ? validation.mutantFiles.filter((f) => f === `${onlyMutant}.cfg` || f === onlyMutant) : validation.mutantFiles;
    if (onlyMutant && targetFiles.length === 0) {
      const msg = `--mutant '${onlyMutant}' matched 0 mutant configs in ${path.relative(rootDir, validation.mutantsDir)}`;
      logErr(`  [FAIL] ${msg}`);
      errors.push(msg);
    }
    log(`\n=== Mutants (${targetFiles.length}) ===`);
    for (const file of targetFiles) {
      const name = file.replace(/\.cfg$/, "");
      const mutantTlaPath = path.join(validation.mutantsDir, `${name}.tla`);
      const expected = MUTANT_EXPECTATIONS[name] ?? [];
      const run = runTlcIsolated(toolchain.javaBin, toolchain.tlaJar, validation.specPath, path.join(validation.mutantsDir, file), `qc-mutant-${name}`, fs.existsSync(mutantTlaPath) ? mutantTlaPath : null);
      const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
      const statsStr = states ? `${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}` : `exit=${run.status}`;
      const caught = !syntaxOrSemanticErr && !deadlock && violatedInvs.length > 0 && (expected.length === 0 || violatedInvs.some((v) => expected.includes(v)));
      mutantResults.push({ name, passed: caught, violatedInvs, expected, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed, output: run.output });
      if (caught) log(`  [PASS] ${name}: caught (${violatedInvs.join(", ")}) [${statsStr}]`);
      else {
        const reason = syntaxOrSemanticErr ? "TLA+ syntax/semantic error" : deadlock ? "Deadlock reached instead of expected invariant" : violatedInvs.length > 0 ? `violated ${violatedInvs.join(", ")} (expected ${expected.join("|")})` : modelCompletedOk ? "NOT CAUGHT (model passed!)" : `unexpected TLC termination (exit=${run.status})`;
        logErr(`  [FAIL] ${name}: ${reason} [${statsStr}]`);
        if (showTrace || syntaxOrSemanticErr) logErr(run.output);
        errors.push(`Mutant ${name} failed: ${reason}`);
      }
    }
  }
  const modelOk = (onlyMutant ? true : mainPassed) && mutantResults.every((m) => m.passed);
  if (modelOk) log(`\n[formal] TLC verified covered files SHA-256: ${drift.actualCoveredSha256}`);
  return { ok: errors.length === 0 && modelOk, cfgOnly: false, driftOnly: false, drift, validation, mainPassed, main: mainResult, mutants: mutantResults, errors };
}

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "bootstrap-only": { type: "boolean", default: false },
      "cfg-only": { type: "boolean", default: false },
      "drift-only": { type: "boolean", default: false },
      "allow-drift": { type: "boolean", default: false },
      "main-only": { type: "boolean", default: false },
      trace: { type: "boolean", default: false },
      mutant: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  return {
    bootstrapOnly: Boolean(values["bootstrap-only"]),
    cfgOnly: Boolean(values["cfg-only"]),
    driftOnly: Boolean(values["drift-only"]),
    allowDrift: Boolean(values["allow-drift"]),
    mainOnly: Boolean(values["main-only"]),
    showTrace: Boolean(values.trace),
    onlyMutant: values.mutant ?? null,
  };
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.bootstrapOnly) {
    bootstrapToolchain(ROOT).catch((err) => {
      console.error(`[bootstrap] FAILED: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
  } else {
    const result = runBlindQcSlaCheck(cli);
    process.exit(result.ok ? 0 : 1);
  }
}

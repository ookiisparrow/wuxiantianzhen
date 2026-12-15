#!/usr/bin/env node
/**
 * Formal verification runner for:
 *   抖店发件 WAL × 售后退单撤件 × 换快递 (DispatchReship.tla)
 *
 * Usage:
 *   npm run formal:dispatch-reship
 *   node scripts/formal/check-dispatch-reship.mjs [--bootstrap-only] [--main-only] [--mutant <name>] [--trace]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_DIR = path.join(ROOT, "formal/dispatch-reship");
const SPEC_FILE = path.join(MODEL_DIR, "DispatchReship.tla");
const MAIN_CFG = path.join(MODEL_DIR, "DispatchReship.cfg");
const CONTROL_CFG = path.join(MODEL_DIR, "control.cfg");
const MUTANTS_DIR = path.join(MODEL_DIR, "mutants");
const TOOLS_DIR = path.join(ROOT, ".tools/formal");
const JDK_DIR = path.join(TOOLS_DIR, "jdk");
const TLA_JAR = path.join(TOOLS_DIR, "tla2tools.jar");
const STATES_DIR = path.join(TOOLS_DIR, "states");

// Keep SYNC_COMMIT and COVERED_FILES in sync with .agents/skills/verify-dispatch-reship-formal/SKILL.md
export const SYNC_COMMIT = "b2a15d1";
export const COVERED_FILES = Object.freeze([
  "packages/workstation/src/drivers/dispatchWalReconciler.ts",
  "packages/workstation/src/drivers/egoCdpDriver.ts",
  "packages/workstation/src/egoDriver.ts",
  "packages/workstation/src/writers/dispatchWriter.ts",
  "packages/workstation/src/stateStore.ts",
  "packages/workstation/src/autopilotEngine.ts",
  "packages/workstation/src/server.ts",
  "packages/cloud/src/services/douyinCsv/reshipAndReset.ts",
  "packages/cloud/src/services/douyinCsv/logisticsSync.ts",
  "packages/cloud/src/services/douyinCsv/dispatchQueue.ts",
  "packages/cloud/src/services/douyinCsv.ts",
  "packages/cloud/src/services/buyerMall.ts",
  "packages/cloud/src/runtime/routes/admin.ts",
]);

// Pinned toolchain versions
const JDK_VERSION_TAG = "jdk-21.0.5+11";
const TLA_RELEASE_TAG = "v1.7.4";
const TLA_DOWNLOAD_URL = `https://github.com/tlaplus/tlaplus/releases/download/${TLA_RELEASE_TAG}/tla2tools.jar`;
const TLA_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

// Known findings documented in .agents/skills/verify-dispatch-reship-formal/SKILL.md.
// Updated only when a finding is confirmed against real code or fixed in product code.
const EXPECTED_MAIN_VIOLATIONS = new Set([]);

// Expected invariant violations for each mutant config (filename without .cfg)
const MUTANT_EXPECTATIONS = Object.freeze({
  no_wal_stuck_fail_closed: ["NoSilentLiveBooking", "AtMostOneLiveBooking"],
  no_cancelled_live_track_alert: ["NoSilentLiveBooking"],
  no_pre_gate_wal_reconcile: ["AtMostOneLiveBooking"],
  no_reship_cancel_before_book: ["AtMostOneLiveBooking"],
  no_skip_voided_track_on_active: ["NoSilentLiveBooking"],
});

const args = new Set(process.argv.slice(2));
const bootstrapOnly = args.has("--bootstrap-only");
const mainOnly = args.has("--main-only");
const showTrace = args.has("--trace");
const mutantArgIdx = process.argv.indexOf("--mutant");
const onlyMutant = mutantArgIdx >= 0 ? process.argv[mutantArgIdx + 1] : null;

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
  const candidates = [
    path.join(dir, "bin", process.platform === "win32" ? "java.exe" : "java"),
    path.join(dir, "Contents/Home/bin/java"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = path.join(dir, entry.name);
    for (const rel of [
      path.join("bin", process.platform === "win32" ? "java.exe" : "java"),
      "Contents/Home/bin/java",
    ]) {
      const p = path.join(sub, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

async function downloadFile(url, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.part-${process.pid}`;
  try {
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} downloading ${url}`);
    }
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpPath));
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    throw err;
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function mapAdoptiumPlatform() {
  const osMap = { darwin: "mac", linux: "linux", win32: "windows" };
  const archMap = { arm64: "aarch64", x64: "x64" };
  const adoptOs = osMap[process.platform];
  const adoptArch = archMap[process.arch];
  if (!adoptOs || !adoptArch) {
    throw new Error(`Unsupported platform/arch for Adoptium JDK bootstrap: ${process.platform}/${process.arch}`);
  }
  return { adoptOs, adoptArch };
}

async function ensureJava() {
  if (process.env.JAVA_HOME) {
    const candidate = findJavaInDir(process.env.JAVA_HOME);
    const ver = candidate ? parseJavaMajorVersion(candidate) : null;
    if (candidate && ver !== null && ver >= 11) return { bin: candidate, source: `JAVA_HOME (JDK ${ver})` };
  }
  const pathVer = parseJavaMajorVersion("java");
  if (pathVer !== null && pathVer >= 11) {
    return { bin: "java", source: `PATH (JDK ${pathVer})` };
  }
  const localJava = findJavaInDir(JDK_DIR);
  const localVer = localJava ? parseJavaMajorVersion(localJava) : null;
  if (localJava && localVer !== null && localVer >= 11) {
    return { bin: localJava, source: `.tools/formal/jdk (JDK ${localVer})` };
  }

  const { adoptOs, adoptArch } = mapAdoptiumPlatform();
  const ext = adoptOs === "windows" ? "zip" : "tar.gz";
  const url = `https://api.adoptium.net/v3/binary/version/${encodeURIComponent(JDK_VERSION_TAG)}/${adoptOs}/${adoptArch}/jdk/hotspot/normal/eclipse`;
  const archivePath = path.join(TOOLS_DIR, `temurin-${JDK_VERSION_TAG}-${adoptOs}-${adoptArch}.${ext}`);
  console.log(`[bootstrap] Downloading pinned Temurin ${JDK_VERSION_TAG} (${adoptOs}/${adoptArch})...`);
  await downloadFile(url, archivePath);
  fs.rmSync(JDK_DIR, { recursive: true, force: true });
  fs.mkdirSync(JDK_DIR, { recursive: true });
  if (ext === "tar.gz") {
    execFileSync("tar", ["-xzf", archivePath, "-C", JDK_DIR], { stdio: "inherit" });
  } else {
    execFileSync("unzip", ["-q", archivePath, "-d", JDK_DIR], { stdio: "inherit" });
  }
  fs.unlinkSync(archivePath);
  const extracted = findJavaInDir(JDK_DIR);
  const ver = extracted ? parseJavaMajorVersion(extracted) : null;
  if (!extracted || ver === null || ver < 11) {
    throw new Error(`Downloaded JDK in ${JDK_DIR} failed version check`);
  }
  return { bin: extracted, source: `.tools/formal/jdk (${JDK_VERSION_TAG}, JDK ${ver})` };
}

async function ensureTlaJar() {
  if (!fs.existsSync(TLA_JAR)) {
    console.log(`[bootstrap] Downloading pinned tla2tools.jar (${TLA_RELEASE_TAG})...`);
    await downloadFile(TLA_DOWNLOAD_URL, TLA_JAR);
  }
  const actualHash = sha256File(TLA_JAR);
  if (TLA_SHA256 === "PENDING_PIN") {
    console.log(`[bootstrap] tla2tools.jar SHA-256: ${actualHash}`);
  } else if (actualHash !== TLA_SHA256) {
    throw new Error(`tla2tools.jar SHA-256 mismatch!\n  expected: ${TLA_SHA256}\n  actual:   ${actualHash}\nDelete ${TLA_JAR} and retry.`);
  }
  return { jar: TLA_JAR, sha256: actualHash };
}

function printDriftReport() {
  console.log(`\n=== Drift Check (SYNC_COMMIT=${SYNC_COMMIT}) ===`);
  let hasDrift = false;
  try {
    const committedDiff = execFileSync("git", ["diff", "--stat", `${SYNC_COMMIT}..HEAD`, "--", ...COVERED_FILES], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
    if (committedDiff) {
      hasDrift = true;
      console.log("[DRIFT] Committed changes since SYNC_COMMIT:");
      console.log(committedDiff);
    }
    const workingDiff = execFileSync("git", ["status", "--short", "--", ...COVERED_FILES], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
    if (workingDiff) {
      hasDrift = true;
      console.log("[DRIFT] Uncommitted working-tree changes in covered files:");
      console.log(workingDiff);
    }
    if (!hasDrift) {
      console.log("Clean: no changes in covered files since SYNC_COMMIT.");
    }
  } catch (err) {
    console.log(`[DRIFT] Unable to run git diff (${err instanceof Error ? err.message : String(err)})`);
  }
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

function runTlc(javaBin, cfgPath, label) {
  const metaDir = path.join(STATES_DIR, `${label}-${process.pid}`);
  fs.rmSync(metaDir, { recursive: true, force: true });
  fs.mkdirSync(metaDir, { recursive: true });
  const tlcArgs = [
    "-XX:+UseParallelGC",
    "-cp",
    TLA_JAR,
    "tlc2.TLC",
    "-workers",
    "auto",
    "-cleanup",
    "-metadir",
    metaDir,
    "-config",
    path.relative(MODEL_DIR, cfgPath),
    path.basename(SPEC_FILE),
  ];
  const res = spawnSync(javaBin, tlcArgs, {
    cwd: MODEL_DIR,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 600_000,
  });
  fs.rmSync(metaDir, { recursive: true, force: true });
  for (const f of fs.readdirSync(MODEL_DIR)) {
    if (f.startsWith("DispatchReship_TTrace_")) {
      fs.rmSync(path.join(MODEL_DIR, f), { force: true });
    }
  }
  const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  return { status: res.status, output, parsed: parseTlcOutput(output) };
}

function readInvariantsFromCfg(cfgPath) {
  const lines = fs.readFileSync(cfgPath, "utf8").split(/\r?\n/);
  const invs = [];
  for (const line of lines) {
    const m = line.match(/^\s*INVARIANT\s+(\w+)/);
    if (m) invs.push(m[1]);
  }
  return invs;
}

function makeSingleInvariantCfg(baseCfgPath, invName, outPath) {
  const lines = fs.readFileSync(baseCfgPath, "utf8").split(/\r?\n/);
  const kept = lines.filter((l) => !/^\s*INVARIANT\s+/.test(l));
  kept.push(`INVARIANT ${invName}`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${kept.join("\n")}\n`, "utf8");
}

async function main() {
  const java = await ensureJava();
  const tla = await ensureTlaJar();
  console.log(`[toolchain] Java: ${java.source}`);
  console.log(`[toolchain] TLC:  ${TLA_RELEASE_TAG} (sha256:${tla.sha256.slice(0, 12)}...)`);

  if (bootstrapOnly) {
    console.log("[bootstrap] Toolchain ready.");
    return;
  }

  printDriftReport();

  let exitCode = 0;

  if (!onlyMutant) {
    console.log("\n=== Main Model (DispatchReship.cfg) ===");
    const mainInvs = readInvariantsFromCfg(MAIN_CFG);
    for (const inv of mainInvs) {
      const singleCfg = path.join(STATES_DIR, `main-${inv}-${process.pid}.cfg`);
      makeSingleInvariantCfg(MAIN_CFG, inv, singleCfg);
      const run = runTlc(java.bin, singleCfg, `main-${inv}`);
      fs.rmSync(singleCfg, { force: true });
      const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
      const statsStr = states
        ? `${states.generated} generated, ${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}`
        : `exit=${run.status}`;

      if (syntaxOrSemanticErr) {
        console.error(`  [FAIL] ${inv}: TLA+ syntax/semantic error`);
        console.error(run.output);
        process.exit(1);
      }
      if (deadlock) {
        console.log(`  [FAIL] ${inv}: Deadlock reached [${statsStr}]`);
        if (showTrace) console.log(run.output);
        exitCode = 1;
      } else if (violatedInvs.includes(inv)) {
        if (EXPECTED_MAIN_VIOLATIONS.has(inv)) {
          console.log(`  [KNOWN FINDING] ${inv}: violated (documented baseline) [${statsStr}]`);
        } else {
          console.log(`  [FAIL] ${inv}: violated (UNEXPECTED) [${statsStr}]`);
          exitCode = 1;
        }
        if (showTrace) console.log(run.output);
      } else if (modelCompletedOk) {
        if (EXPECTED_MAIN_VIOLATIONS.has(inv)) {
          console.log(`  [PASS - RESOLVED!] ${inv}: previously documented finding now passes [${statsStr}]`);
        } else {
          console.log(`  [PASS] ${inv} [${statsStr}]`);
        }
      } else {
        console.log(`  [FAIL] ${inv}: unexpected TLC termination [${statsStr}]`);
        console.error(run.output);
        exitCode = 1;
      }
    }
  }

  if (!mainOnly && !onlyMutant && fs.existsSync(CONTROL_CFG)) {
    console.log("\n=== Control Baseline (control.cfg — must PASS all invariants) ===");
    const ctrlRun = runTlc(java.bin, CONTROL_CFG, "control");
    const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = ctrlRun.parsed;
    const statsStr = states
      ? `${states.generated} generated, ${states.distinct} distinct${elapsed ? ` (${elapsed})` : ""}`
      : `exit=${ctrlRun.status}`;
    if (syntaxOrSemanticErr) {
      console.error("  [FAIL] control: TLA+ syntax/semantic error");
      console.error(ctrlRun.output);
      exitCode = 1;
    } else if (modelCompletedOk && violatedInvs.length === 0 && !deadlock) {
      console.log(`  [PASS] control: all invariants hold [${statsStr}]`);
    } else {
      console.log(`  [FAIL] control: violated ${violatedInvs.join(", ") || (deadlock ? "Deadlock" : "error")} [${statsStr}]`);
      if (showTrace) console.log(ctrlRun.output);
      exitCode = 1;
    }
  }

  if (!mainOnly && fs.existsSync(MUTANTS_DIR)) {
    const mutantFiles = fs
      .readdirSync(MUTANTS_DIR)
      .filter((f) => f.endsWith(".cfg"))
      .sort()
      .filter((f) => !onlyMutant || f === `${onlyMutant}.cfg` || f === onlyMutant);

    console.log(`\n=== Mutants (${mutantFiles.length}) ===`);
    for (const file of mutantFiles) {
      const name = file.replace(/\.cfg$/, "");
      const cfgPath = path.join(MUTANTS_DIR, file);
      const run = runTlc(java.bin, cfgPath, `mutant-${name}`);
      const { violatedInvs, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
      const expected = MUTANT_EXPECTATIONS[name];
      const statsStr = states ? `${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}` : `exit=${run.status}`;

      if (syntaxOrSemanticErr) {
        console.log(`  [FAIL] ${name}: TLA+ syntax/semantic error`);
        console.error(run.output);
        exitCode = 1;
      } else if (violatedInvs.length > 0) {
        const matched = !expected || violatedInvs.some((v) => expected.includes(v));
        if (matched) {
          console.log(`  [PASS] ${name}: caught (${violatedInvs.join(", ")}) [${statsStr}]`);
        } else {
          console.log(`  [FAIL] ${name}: violated ${violatedInvs.join(", ")} (expected ${expected.join("|")}) [${statsStr}]`);
          exitCode = 1;
        }
      } else if (modelCompletedOk) {
        console.log(`  [FAIL] ${name}: NOT CAUGHT (model passed!) [${statsStr}]`);
        exitCode = 1;
      } else {
        console.log(`  [FAIL] ${name}: unexpected TLC termination [${statsStr}]`);
        console.error(run.output);
        exitCode = 1;
      }
      if (showTrace && onlyMutant) {
        console.log(run.output);
      }
    }
  }

  process.exit(exitCode);
}

main().catch((err) => {
  console.error(`[error] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

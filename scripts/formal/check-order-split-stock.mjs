#!/usr/bin/env node
/**
 * Formal verification runner for:
 *   Whole-Parent Poison-SKU Isolation x Partial Refund Split x Ready-Stock Reservation
 *   (formal/order-split-stock/OrderSplitStock.tla)
 *
 * Usage:
 *   node scripts/formal/check-order-split-stock.mjs [--cfg-only] [--main-only] [--mutant <name>] [--trace]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_REL_DIR = "formal/order-split-stock";
const SPEC_FILENAME = "OrderSplitStock.tla";
const MAIN_CFG_FILENAME = "OrderSplitStock.cfg";
const TLA_RELEASE_TAG = "v1.7.4";
const TLA_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

export const REQUIRED_MAIN_INVARIANTS = Object.freeze([
  "TypeOK",
  "SkuQuantityConservation",
  "NoPoisonedSiblingDispatched",
  "NoStaleWaybillShippedAfterSplit",
  "StockReservationConservation",
]);

export const MUTANT_EXPECTATIONS = Object.freeze({
  no_sibling_poison_isolation: ["NoPoisonedSiblingDispatched"],
  no_partial_refund_split_freeze: ["NoStaleWaybillShippedAfterSplit"],
  no_circuit_open_stock_rollback: ["StockReservationConservation"],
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

export function validateOrderSplitStockConfigs(rootDir = ROOT) {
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

function runTlcIsolated(javaBin, tlaJar, specPath, cfgPath, label) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-tlc-${label}-`));
  try {
    const tmpSpec = path.join(workDir, SPEC_FILENAME);
    const tmpCfg = path.join(workDir, "run.cfg");
    const metaDir = path.join(workDir, "meta");
    fs.copyFileSync(specPath, tmpSpec);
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
      SPEC_FILENAME,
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

export function runOrderSplitStockCheck(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const cfgOnly = Boolean(opts.cfgOnly);
  const mainOnly = Boolean(opts.mainOnly);
  const onlyMutant = opts.onlyMutant ?? null;
  const showTrace = Boolean(opts.showTrace);
  const silent = Boolean(opts.silent);
  const log = (...m) => {
    if (!silent) console.log(...m);
  };
  const logErr = (...m) => {
    if (!silent) console.error(...m);
  };

  const validation = validateOrderSplitStockConfigs(rootDir);
  if (!validation.ok) {
    for (const e of validation.errors) logErr(`[CONFIG] ${e}`);
    return {
      ok: false,
      cfgOnly,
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
      validation,
      mainPassed: false,
      main: null,
      mutants: [],
      errors: [errMsg],
    };
  }

  log(`[toolchain] Java: ${toolchain.javaSource}`);
  log(`[toolchain] TLC:  ${TLA_RELEASE_TAG} (sha256:${toolchain.jarSha256.slice(0, 12)}...)`);

  const errors = [];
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
      const expected = MUTANT_EXPECTATIONS[name] ?? [];
      const run = runTlcIsolated(toolchain.javaBin, toolchain.tlaJar, validation.specPath, cfgPath, `mutant-${name}`);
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

  const ok = errors.length === 0 && (onlyMutant ? true : mainPassed) && mutantResults.every((m) => m.passed);
  return {
    ok,
    cfgOnly: false,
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
    mainOnly: args.has("--main-only"),
    showTrace: args.has("--trace"),
    onlyMutant: mutantIdx >= 0 ? argv[mutantIdx + 1] ?? null : null,
  };
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const cli = parseCliArgs(process.argv.slice(2));
  const result = runOrderSplitStockCheck(cli);
  process.exit(result.ok ? 0 : 1);
}

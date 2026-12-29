import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { parseJsTsAst, scanJsTsModuleSpecifiers } from "../audit/js-lexer.mjs";
import { isMainModule } from "../verify-receipt.mjs";
import { TLA_JAR_SHA256, findFormalToolchain, findJavaInDir, parseJavaMajorVersion } from "./java-locator.mjs";

export { isMainModule };

export const DEFAULT_JDK_VERSION_TAG = "jdk-21.0.5+11";
export const DEFAULT_TLA_RELEASE_TAG = "v1.7.4";
export const DEFAULT_TLA_DOWNLOAD_URL = `https://github.com/tlaplus/tlaplus/releases/download/${DEFAULT_TLA_RELEASE_TAG}/tla2tools.jar`;
export const DEFAULT_TLA_SHA256 = TLA_JAR_SHA256;
export const SHARED_BARREL_REL = "packages/shared/src/index.ts";

const TLA_MODULE_HEADER_RE = /^[ \t]*-{4,}[ \t]*MODULE[ \t]+([A-Za-z_]\w*)[ \t]*-{4,}/m;
const CFG_KEYWORDS = new Set([
  "SPECIFICATION", "INIT", "NEXT", "CONSTANT", "CONSTANTS",
  "INVARIANT", "INVARIANTS", "PROPERTY", "PROPERTIES",
  "SYMMETRY", "VIEW", "CONSTRAINT", "CONSTRAINTS",
  "ACTION_CONSTRAINT", "ACTION_CONSTRAINTS", "CHECK_DEADLOCK",
  "POSTCONDITION", "ALIAS", "TYPE", "TYPE_CONSTRAINT",
]);
const QUERY_OR_HASH_RE = /[?#][\s\S]*$/;
const MODULE_FILE_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/;
const SANY_ERROR_RE =
  /(?:Semantic errors:|Fatal errors|Lexical error|Was expecting|Parsing or semantic analysis failed|\*\*\*\s*Errors:|Exception in thread)/i;
const TLC_ERROR_RE =
  /(?:Semantic errors:|Fatal errors|Lexical error|Was expecting|Parsing or semantic analysis failed|\*\*\*\s*Errors:|Exception in thread|TLC threw an unexpected exception|Error:\s+TLC threw|Evaluating assumption .* failed)/i;
const RETIRED_SKILL_SYNC_RE = /\b(?:SYNC_COMMIT|SYNC_COVERED_SHA256)\b/;

export function lexTlaComments(src) {
  let out = "";
  let codeOut = "";
  let i = 0;
  let depth = 0;
  let inString = false;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (depth === 0) {
      if (inString) {
        if (ch === "\\" && i + 1 < src.length) {
          out += `${ch}${next}`;
          codeOut += "  ";
          i += 2;
          continue;
        }
        if (ch === '"' || ch === "\n" || ch === "\r") {
          inString = false;
          out += ch;
          codeOut += ch;
          i += 1;
          continue;
        }
        out += ch;
        codeOut += " ";
        i += 1;
        continue;
      }
      if (ch === '"') { inString = true; out += ch; codeOut += ch; i += 1; continue; }
      if (ch === "\\" && next === "*") {
        while (i < src.length && src[i] !== "\n" && src[i] !== "\r") {
          out += " ";
          codeOut += " ";
          i += 1;
        }
        continue;
      }
      if (ch === "(" && next === "*") { depth = 1; out += "  "; codeOut += "  "; i += 2; continue; }
      out += ch;
      codeOut += ch;
      i += 1;
      continue;
    }
    if (ch === "(" && next === "*") { depth += 1; out += "  "; codeOut += "  "; i += 2; }
    else if (ch === "*" && next === ")") { depth -= 1; out += "  "; codeOut += "  "; i += 2; }
    else {
      const ws = ch === "\n" || ch === "\r" ? ch : " ";
      out += ws;
      codeOut += ws;
      i += 1;
    }
  }
  return { stripped: out, strippedCode: codeOut, unclosedBlockComment: depth > 0 };
}

function lexTlaModule(rawSrc) {
  const headerM = TLA_MODULE_HEADER_RE.exec(rawSrc);
  const startIdx = headerM ? headerM.index : 0;
  const preBlank = startIdx > 0 ? rawSrc.slice(0, startIdx).replace(/[^\r\n]/g, " ") : "";
  const bodyLex = lexTlaComments(rawSrc.slice(startIdx));
  const fullStripped = `${preBlank}${bodyLex.stripped}`;
  const fullCode = `${preBlank}${bodyLex.strippedCode}`;
  const searchOffset = headerM ? headerM.index + headerM[0].length : 0;
  const relEndM = /={4,}/.exec(fullCode.slice(searchOffset));
  const endIdx = relEndM ? searchOffset + relEndM.index : -1;
  const endLen = relEndM ? relEndM[0].length : 0;
  return {
    headerMatch: headerM,
    stripped: endIdx >= 0 ? fullStripped.slice(0, endIdx) : fullStripped,
    fullCode,
    unclosedBlockComment: bodyLex.unclosedBlockComment,
    endIdx,
    endLen,
  };
}

export function stripTlaComments(src) {
  return lexTlaModule(src).stripped;
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function isFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function toPosixRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).replace(/\\/g, "/");
}

function stripQueryHash(spec) {
  return spec.replace(QUERY_OR_HASH_RE, "");
}

function formatTlcStats(run) {
  const { states, elapsed } = run.parsed;
  return states ? `${states.generated} generated, ${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}` : `exit=${run.status}`;
}

export function checkTlaClosingDelimiter(filePath, displayName) {
  const rawSrc = fs.readFileSync(filePath, "utf8");
  const mod = lexTlaModule(rawSrc);
  if (mod.unclosedBlockComment) {
    return [`${displayName} contains unclosed (* ... *) block comment`];
  }
  if (mod.endIdx < 0) return [`${displayName} missing closing ==== module delimiter`];
  const beforeOnLine = mod.fullCode.slice(0, mod.endIdx).split(/\r?\n/).pop()?.trim() ?? "";
  if (beforeOnLine.length > 0) {
    return [`${displayName} contains inline closing ==== module delimiter after code: ${beforeOnLine.slice(0, 80)}`];
  }
  const trailing = rawSrc.slice(mod.endIdx + mod.endLen).trim();
  if (trailing.length > 0) {
    return [`${displayName} contains trailing content after closing ====: ${trailing.slice(0, 80)}`];
  }
  return [];
}

async function downloadFile(url, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp-${process.pid}`;
  try {
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} downloading ${url}`);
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
  if (!adoptOs || !adoptArch) {
    throw new Error(`Unsupported platform/arch for Adoptium JDK bootstrap: ${process.platform}/${process.arch}`);
  }
  return { adoptOs, adoptArch };
}

export async function bootstrapFormalToolchain(rootDir, opts = {}) {
  const toolsDir = path.join(rootDir, ".tools/formal");
  const jdkDir = path.join(toolsDir, "jdk");
  const localTlaJar = path.join(toolsDir, "tla2tools.jar");
  const jdkTag = opts.jdkVersionTag ?? DEFAULT_JDK_VERSION_TAG;
  const tlaTag = opts.tlaReleaseTag ?? DEFAULT_TLA_RELEASE_TAG;
  const expectedSha256 = opts.expectedSha256 ?? DEFAULT_TLA_SHA256;

  const existing = findFormalToolchain(rootDir, { expectedSha256 });
  let javaBin = existing.javaBin;
  let javaSource = existing.javaSource;

  if (!javaBin) {
    const { adoptOs, adoptArch } = mapAdoptiumPlatform();
    const ext = adoptOs === "windows" ? "zip" : "tar.gz";
    const url = `https://api.adoptium.net/v3/binary/version/${encodeURIComponent(jdkTag)}/${adoptOs}/${adoptArch}/jdk/hotspot/normal/eclipse`;
    const archivePath = path.join(toolsDir, `temurin-${jdkTag}-${adoptOs}-${adoptArch}.${ext}`);
    console.log(`[bootstrap] Downloading pinned Temurin ${jdkTag} (${adoptOs}/${adoptArch})...`);
    await downloadFile(url, archivePath);
    fs.rmSync(jdkDir, { recursive: true, force: true });
    fs.mkdirSync(jdkDir, { recursive: true });
    const unpackCmd = ext === "tar.gz" ? ["tar", ["-xzf", archivePath, "-C", jdkDir]] : ["unzip", ["-q", archivePath, "-d", jdkDir]];
    execFileSync(unpackCmd[0], unpackCmd[1], { stdio: "inherit" });
    fs.unlinkSync(archivePath);
    const extracted = findJavaInDir(jdkDir);
    const ver = extracted ? parseJavaMajorVersion(extracted) : null;
    if (!extracted || ver === null || ver < 11) throw new Error(`Downloaded JDK in ${jdkDir} failed version check`);
    javaBin = extracted;
    javaSource = `.tools/formal/jdk (${jdkTag}, JDK ${ver})`;
  }

  let tlaJar = existing.jarValid && existing.tlaJar ? existing.tlaJar : localTlaJar;
  if (!existing.jarValid) {
    if (!fs.existsSync(localTlaJar)) {
      console.log(`[bootstrap] Downloading pinned tla2tools.jar (${tlaTag})...`);
      await downloadFile(opts.tlaDownloadUrl ?? DEFAULT_TLA_DOWNLOAD_URL, localTlaJar);
    }
    tlaJar = localTlaJar;
  }
  const actualHash = existing.jarValid && tlaJar === existing.tlaJar ? existing.jarSha256 : sha256File(tlaJar);
  if (actualHash !== expectedSha256) {
    throw new Error(`tla2tools.jar SHA-256 mismatch!\n  expected: ${expectedSha256}\n  actual:   ${actualHash}\nDelete ${tlaJar} and retry.`);
  }
  console.log(`[toolchain] Java: ${javaSource}\n[toolchain] TLC:  ${tlaTag} (sha256:${actualHash.slice(0, 12)}...)`);
  return { javaBin, javaSource, tlaJar, jarSha256: actualHash };
}

function tokenizeTlcCfg(stripped) {
  const tokens = [];
  let i = 0;
  while (i < stripped.length) {
    const ch = stripped[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '"') {
      let j = i + 1;
      while (j < stripped.length && stripped[j] !== '"' && stripped[j] !== "\n" && stripped[j] !== "\r") {
        j += stripped[j] === "\\" && j + 1 < stripped.length ? 2 : 1;
      }
      if (stripped[j] === '"') j += 1;
      tokens.push(stripped.slice(i, j));
      i = j;
      continue;
    }
    if (ch === "{" || ch === "[") {
      const closeCh = ch === "{" ? "}" : "]";
      let depth = 1;
      let j = i + 1;
      while (j < stripped.length && depth > 0) {
        if (stripped[j] === ch) depth += 1;
        else if (stripped[j] === closeCh) depth -= 1;
        j += 1;
      }
      tokens.push(stripped.slice(i, j));
      i = j;
      continue;
    }
    if (ch === "<" && stripped[i + 1] === "-") { tokens.push("<-"); i += 2; continue; }
    if (ch === "=") { tokens.push("="); i += 1; continue; }
    let j = i;
    while (j < stripped.length && !/[\s"={[]/.test(stripped[j]) && !(stripped[j] === "<" && stripped[j + 1] === "-")) {
      j += 1;
    }
    tokens.push(stripped.slice(i, j));
    i = j;
  }
  return tokens;
}

export function parseTlcCfg(cfgPath) {
  const empty = {
    ok: false, unclosedBlockComment: false, sections: new Set(), invariants: [],
    specifications: [], inits: [], nexts: [], checkDeadlock: [], constraints: [], overrides: new Set(),
  };
  if (!fs.existsSync(cfgPath)) return empty;
  const { stripped, unclosedBlockComment } = lexTlaComments(fs.readFileSync(cfgPath, "utf8"));
  if (unclosedBlockComment) return { ...empty, unclosedBlockComment: true };
  const tokens = tokenizeTlcCfg(stripped);
  const sections = new Set();
  const invariants = [];
  const specifications = [];
  const inits = [];
  const nexts = [];
  const checkDeadlock = [];
  const constraints = [];
  const overrides = new Set();
  let section = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    if (CFG_KEYWORDS.has(tok) && prev !== "=" && prev !== "<-") {
      section = tok;
      sections.add(tok);
      continue;
    }
    if ((section === "INVARIANT" || section === "INVARIANTS") && /^\w+$/.test(tok)) invariants.push(tok);
    else if (section === "SPECIFICATION" && /^\w+$/.test(tok)) specifications.push(tok);
    else if (section === "INIT" && /^\w+$/.test(tok)) inits.push(tok);
    else if (section === "NEXT" && /^\w+$/.test(tok)) nexts.push(tok);
    else if (section === "CHECK_DEADLOCK") checkDeadlock.push(tok);
    else if (section === "CONSTRAINT" || section === "CONSTRAINTS" || section === "ACTION_CONSTRAINT" || section === "ACTION_CONSTRAINTS") {
      constraints.push(tok);
    } else if ((section === "CONSTANT" || section === "CONSTANTS") && /^\w+$/.test(tok)) {
      if (tokens[i + 1] === "<-" || tokens[i + 1] === "=") overrides.add(tok);
    }
  }
  return {
    ok: true, unclosedBlockComment: false, sections, invariants: [...new Set(invariants)],
    specifications, inits, nexts, checkDeadlock, constraints, overrides,
  };
}

export function readInvariantsFromCfg(cfgPath) {
  return parseTlcCfg(cfgPath).invariants;
}

function validateParsedCfgPolicy(cfgDisplay, parsed, protectedNames) {
  const errors = [];
  if (parsed.unclosedBlockComment) errors.push(`${cfgDisplay} contains unclosed (* ... *) block comment`);
  if (parsed.checkDeadlock.some((v) => v.toUpperCase() === "FALSE")) {
    errors.push(`${cfgDisplay} disables deadlock checking via CHECK_DEADLOCK FALSE`);
  }
  if (
    parsed.sections.has("CONSTRAINT") || parsed.sections.has("CONSTRAINTS") ||
    parsed.sections.has("ACTION_CONSTRAINT") || parsed.sections.has("ACTION_CONSTRAINTS")
  ) {
    errors.push(`${cfgDisplay} declares unauthorized state/action CONSTRAINT pruning`);
  }
  for (const name of protectedNames) {
    if (name && parsed.overrides.has(name)) {
      errors.push(`${cfgDisplay} overrides protected invariant/spec operator '${name}' in CONSTANTS`);
    }
  }
  return errors;
}

function collectDefinedTlaOperators(specPath) {
  if (!specPath || !isFile(specPath)) return null;
  const stripped = stripTlaComments(fs.readFileSync(specPath, "utf8"));
  if (!TLA_MODULE_HEADER_RE.test(stripped)) return null;
  const defs = new Set();
  for (const m of stripped.matchAll(/^\s*([A-Za-z_]\w*)\s*(?:\([^)]*\))?\s*==/gm)) {
    defs.add(m[1]);
  }
  return defs;
}

export function validateMainInvariants(mainCfgFilename, requiredMainInvariants, mainInvs) {
  const errors = [];
  if (mainInvs.length === 0) errors.push(`${mainCfgFilename} declares 0 invariants — refusing silent pass`);
  for (const req of requiredMainInvariants) {
    if (!mainInvs.includes(req)) {
      errors.push(`${mainCfgFilename} missing required invariant '${req}' (found: [${mainInvs.join(", ")}])`);
    }
  }
  return errors;
}

export function validateMutantConfigs(mutantsDir, mutantExpectations, targetMutant = null, opts = {}) {
  const displayDir = opts.displayDir ?? mutantsDir;
  const mainDefs = opts.mainSpecDefs ?? collectDefinedTlaOperators(opts.mainSpecPath ?? null);
  const errors = [];
  if (!fs.existsSync(mutantsDir) || !fs.statSync(mutantsDir).isDirectory()) {
    return { ok: false, files: [], errors: [`Missing mutants directory: ${displayDir}`] };
  }
  const entries = fs.readdirSync(mutantsDir).sort();
  const allCfgFiles = entries.filter((f) => f.endsWith(".cfg"));
  const allTlaFiles = entries.filter((f) => f.endsWith(".tla"));
  let matched = null;
  if (targetMutant !== null && targetMutant !== undefined) {
    const cleanTarget = String(targetMutant).trim();
    if (!cleanTarget) {
      errors.push("--mutant requires a non-empty mutant config name");
      return { ok: false, files: [], errors };
    }
    matched = allCfgFiles.filter((f) => f === `${cleanTarget}.cfg` || f === cleanTarget);
    if (matched.length === 0) errors.push(`--mutant '${cleanTarget}' matched 0 mutant configs in ${displayDir}`);
  }
  const cfgsToCheck = opts.validateAll || matched === null ? allCfgFiles : matched;
  const tlasToCheck = opts.validateAll || matched === null
    ? allTlaFiles
    : allTlaFiles.filter((t) => matched.includes(`${t.replace(/\.tla$/, "")}.cfg`));
  for (const cfgFile of cfgsToCheck) {
    const name = cfgFile.replace(/\.cfg$/, "");
    if (!Object.hasOwn(mutantExpectations, name)) {
      errors.push(`Unregistered mutant config '${cfgFile}' in ${displayDir}`);
    }
  }
  for (const tlaFile of tlasToCheck) {
    const name = tlaFile.replace(/\.tla$/, "");
    if (!Object.hasOwn(mutantExpectations, name)) {
      errors.push(`Orphan mutant spec '${tlaFile}' without registered mutant expectation in ${displayDir}`);
    }
    errors.push(...checkTlaClosingDelimiter(path.join(mutantsDir, tlaFile), `Mutant spec '${tlaFile}'`));
  }
  const presentNames = new Set(allCfgFiles.map((f) => f.replace(/\.cfg$/, "")));
  const expectationEntries = opts.validateAll || matched === null
    ? Object.entries(mutantExpectations)
    : matched
      .map((f) => f.replace(/\.cfg$/, ""))
      .filter((name) => Object.hasOwn(mutantExpectations, name))
      .map((name) => [name, mutantExpectations[name]]);
  for (const [expectedName, expectedInvs] of expectationEntries) {
    if (!presentNames.has(expectedName)) {
      errors.push(`Missing required mutant config '${expectedName}.cfg' in ${displayDir}`);
      continue;
    }
    if (!Array.isArray(expectedInvs) || expectedInvs.length === 0) {
      errors.push(`Mutant expectation '${expectedName}' must declare >= 1 target invariant`);
      continue;
    }
    const cfgAbs = path.join(mutantsDir, `${expectedName}.cfg`);
    const parsedCfg = parseTlcCfg(cfgAbs);
    errors.push(
      ...validateParsedCfgPolicy(`Mutant config '${expectedName}.cfg'`, parsedCfg, [
        ...expectedInvs, ...parsedCfg.invariants, ...parsedCfg.specifications,
      ]),
    );
    for (const inv of expectedInvs) {
      if (!parsedCfg.invariants.includes(inv)) {
        errors.push(`Mutant config '${expectedName}.cfg' missing expected invariant '${inv}'`);
      }
    }
    const hasSpec = parsedCfg.specifications.length === 1 || (parsedCfg.inits.length === 1 && parsedCfg.nexts.length === 1);
    if (!hasSpec) {
      errors.push(`Mutant config '${expectedName}.cfg' must declare SPECIFICATION (or INIT + NEXT)`);
      continue;
    }
    const specIdent = parsedCfg.specifications[0] ?? null;
    const mutantTlaAbs = path.join(mutantsDir, `${expectedName}.tla`);
    const hasMutantTla = isFile(mutantTlaAbs);
    const mutantDefs = hasMutantTla ? collectDefinedTlaOperators(mutantTlaAbs) : null;
    if (specIdent) {
      if (!hasMutantTla && mainDefs && !mainDefs.has(specIdent)) {
        errors.push(`Mutant config '${expectedName}.cfg' declares SPECIFICATION ${specIdent} absent from main spec, but '${expectedName}.tla' is missing`);
      } else if (hasMutantTla && mutantDefs && !mutantDefs.has(specIdent) && (!mainDefs || !mainDefs.has(specIdent))) {
        errors.push(`Mutant config '${expectedName}.cfg' declares SPECIFICATION ${specIdent} absent from '${expectedName}.tla' and main spec`);
      }
    }
    if (mainDefs) {
      for (const inv of expectedInvs) {
        if (!mainDefs.has(inv) && (!mutantDefs || !mutantDefs.has(inv))) {
          errors.push(`Mutant config '${expectedName}.cfg' references undefined invariant '${inv}'`);
        }
      }
    }
  }
  if (allCfgFiles.length === 0) errors.push(`No mutant .cfg files found in ${displayDir}`);
  return { ok: errors.length === 0, files: matched ?? allCfgFiles, errors };
}

export function validateFormalConfigs(rootDir, config, opts = {}) {
  const modelDir = path.join(rootDir, config.modelRelDir);
  const specPath = path.join(modelDir, config.specFilename);
  const mainCfgPath = path.join(modelDir, config.mainCfgFilename);
  const mutantsDir = path.join(modelDir, "mutants");
  const coveredFiles = opts.coveredFiles ?? config.coveredFiles ?? [];
  const errors = [];
  let mainDefs = null;
  if (!isFile(specPath)) {
    errors.push(`Missing TLA+ spec: ${toPosixRel(rootDir, specPath)}`);
  } else {
    errors.push(...checkTlaClosingDelimiter(specPath, config.specFilename));
    mainDefs = collectDefinedTlaOperators(specPath);
    if (mainDefs) {
      for (const req of config.requiredMainInvariants) {
        if (!mainDefs.has(req)) errors.push(`${config.specFilename} missing required invariant operator '${req}'`);
      }
    }
  }
  let mainInvariants = [];
  if (!isFile(mainCfgPath)) {
    errors.push(`Missing main config: ${toPosixRel(rootDir, mainCfgPath)}`);
  } else {
    const parsedMain = parseTlcCfg(mainCfgPath);
    mainInvariants = parsedMain.invariants;
    errors.push(
      ...validateParsedCfgPolicy(config.mainCfgFilename, parsedMain, [
        ...config.requiredMainInvariants, ...mainInvariants, ...parsedMain.specifications,
      ]),
    );
    errors.push(...validateMainInvariants(config.mainCfgFilename, config.requiredMainInvariants, mainInvariants));
    const hasSpec = parsedMain.specifications.length === 1 || (parsedMain.inits.length === 1 && parsedMain.nexts.length === 1);
    if (!hasSpec) {
      errors.push(`${config.mainCfgFilename} must declare SPECIFICATION (or INIT + NEXT)`);
    } else if (mainDefs && parsedMain.specifications[0] && !mainDefs.has(parsedMain.specifications[0])) {
      errors.push(`${config.mainCfgFilename} declares SPECIFICATION ${parsedMain.specifications[0]} absent from ${config.specFilename}`);
    }
  }
  for (const rel of coveredFiles) {
    if (!isFile(path.join(rootDir, rel))) {
      errors.push(`Missing covered file: ${rel} (fail-closed)`);
    }
  }
  const mutantValidation = validateMutantConfigs(mutantsDir, config.mutantExpectations, opts.targetMutant ?? null, {
    displayDir: toPosixRel(rootDir, mutantsDir),
    mainSpecDefs: mainDefs,
    mainSpecPath: specPath,
    validateAll: true,
  });
  errors.push(...mutantValidation.errors);
  return {
    ok: errors.length === 0,
    errors: [...new Set(errors)],
    specPath,
    mainCfgPath,
    mutantsDir,
    mainInvariants,
    mutantFiles: mutantValidation.files,
  };
}

export function parseTlcOutput(output) {
  const violatedInvs = [
    ...output.matchAll(/Error:\s+Invariant\s+(\w+)\s+is\s+violated(?:\.|\s+by\s+the\s+initial\s+state:)/g),
  ].map((m) => m[1]);
  const deadlock = /Error:\s+Deadlock reached\./.test(output);
  const syntaxOrSemanticErr = TLC_ERROR_RE.test(output);
  const modelCompletedOk = /Model checking completed\. No error has been found\./.test(output);
  const statesMatch = output.match(/(\d+)\s+states generated,\s+(\d+)\s+distinct states found/);
  const states = statesMatch ? { generated: Number(statesMatch[1]), distinct: Number(statesMatch[2]) } : null;
  const elapsed = output.match(/Finished in\s+(.+?)\s+at/)?.[1] ?? null;
  return { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed };
}

export function evaluateMutantTlcRun(run, expected = []) {
  const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk } = run.parsed;
  const caught =
    run.status === 12 &&
    !syntaxOrSemanticErr &&
    !deadlock &&
    !modelCompletedOk &&
    expected.length > 0 &&
    violatedInvs.length > 0 &&
    violatedInvs.every((v) => expected.includes(v));
  let reason = null;
  if (!caught) {
    if (syntaxOrSemanticErr || run.status === 150 || run.status === 151) {
      reason = `TLA+ syntax/semantic/config error (exit=${run.status})`;
    } else if (deadlock || run.status === 11) {
      reason = "Deadlock reached instead of expected invariant";
    } else if (violatedInvs.length > 0) {
      reason = `violated ${violatedInvs.join(", ")} (expected ${expected.join("|")})`;
    } else if (modelCompletedOk && run.status === 0) {
      reason = "NOT CAUGHT (model passed!)";
    } else {
      reason = `unexpected TLC termination (exit=${run.status})`;
    }
  }
  return { caught, reason };
}

export function runTlcIsolated({
  javaBin, tlaJar, specPath, specFilename, cfgPath, label,
  mutantTlaPath = null, timeoutMs = 120_000, maxBuffer = 16 * 1024 * 1024,
}) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-tlc-${label}-`));
  try {
    const metaDir = path.join(workDir, "meta");
    fs.copyFileSync(specPath, path.join(workDir, specFilename));
    let runSpecName = specFilename;
    if (mutantTlaPath && fs.existsSync(mutantTlaPath)) {
      runSpecName = path.basename(mutantTlaPath);
      fs.copyFileSync(mutantTlaPath, path.join(workDir, runSpecName));
    }
    fs.copyFileSync(cfgPath, path.join(workDir, "run.cfg"));
    fs.mkdirSync(metaDir, { recursive: true });
    const args = [
      "-XX:+UseParallelGC", "-cp", tlaJar, "tlc2.TLC",
      "-workers", "auto", "-cleanup", "-metadir", metaDir, "-config", "run.cfg", runSpecName,
    ];
    const res = spawnSync(javaBin, args, { cwd: workDir, encoding: "utf8", maxBuffer, timeout: timeoutMs });
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    return { status: res.status, output, parsed: parseTlcOutput(output) };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function resolveLocalModule(rootDir, fromAbs, spec) {
  if (spec.includes("\\")) return null;
  let base;
  if (spec === "@wxtz/shared") {
    base = path.join(rootDir, SHARED_BARREL_REL);
  } else if (spec.startsWith("@wxtz/shared/")) {
    const sub = spec.slice("@wxtz/shared/".length);
    const sharedRoot = path.resolve(rootDir, "packages/shared/src");
    base = path.resolve(sharedRoot, sub);
    const relToShared = toPosixRel(sharedRoot, base);
    if (!sub || !relToShared || relToShared.startsWith("..") || path.isAbsolute(relToShared)) return null;
  } else {
    base = path.resolve(path.dirname(fromAbs), spec);
  }
  const isDirIntent = spec !== "@wxtz/shared" && (
    spec === "." || spec === ".." || spec.endsWith("/") || spec.endsWith("/.") || spec.endsWith("/..")
  );
  if (isDirIntent) {
    return [
      path.join(base, "index.ts"), path.join(base, "index.mts"), path.join(base, "index.cts"),
      path.join(base, "index.js"), path.join(base, "index.mjs"), path.join(base, "index.cjs"),
    ].find(isFile) ?? null;
  }
  const candidates = [base];
  if (/\.[cm]?js$/.test(base)) {
    candidates.push(base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"), base.replace(/\.mjs$/, ".mts"), base.replace(/\.cjs$/, ".cts"));
  }
  candidates.push(
    `${base}.ts`, `${base}.mts`, `${base}.cts`, `${base}.js`, `${base}.mjs`, `${base}.cjs`,
    path.join(base, "index.ts"), path.join(base, "index.mts"), path.join(base, "index.js"),
  );
  return candidates.find(isFile) ?? null;
}

function getModuleExportName(node) {
  return node?.type === "Identifier" ? node.name : node?.type === "Literal" ? String(node.value) : null;
}

function collectPatternBindings(pattern, addBinding) {
  if (!pattern) return;
  if (pattern.type === "Identifier") addBinding(pattern.name);
  else if (pattern.type === "ObjectPattern") {
    for (const p of pattern.properties ?? []) collectPatternBindings(p.type === "RestElement" ? p.argument : p.value, addBinding);
  } else if (pattern.type === "ArrayPattern") {
    for (const elem of pattern.elements ?? []) collectPatternBindings(elem, addBinding);
  } else if (pattern.type === "AssignmentPattern") collectPatternBindings(pattern.left, addBinding);
  else if (pattern.type === "RestElement") collectPatternBindings(pattern.argument, addBinding);
}

function workspaceOwnerOfRel(rel) {
  const m = /^packages\/([^/]+)\//.exec(rel);
  return m ? `packages/${m[1]}` : null;
}

function isBareDirectoryRelative(spec) {
  if (spec === "." || spec === "..") return true;
  if (!spec.startsWith("./") && !spec.startsWith("../")) return false;
  if (spec.endsWith("/.") || spec.endsWith("/..")) return true;
  const norm = path.posix.normalize(spec);
  if (norm === "." || norm === ".." || norm === "./" || norm === "../") return true;
  const parts = norm.split("/").filter((p) => p.length > 0);
  return parts.length === 0 || parts.every((p) => p === "." || p === "..");
}

function isEscapingSharedSubpath(spec) {
  if (!spec.startsWith("@wxtz/shared/")) return false;
  const sub = spec.slice("@wxtz/shared/".length);
  if (!sub || sub.startsWith("/") || sub.includes("\\")) return true;
  const norm = path.posix.normalize(sub);
  return norm === "." || norm === ".." || norm.startsWith("../");
}

function isCrossWorkspaceNonShared(spec) {
  return spec === "@wxtz" || (spec.startsWith("@wxtz/") && spec !== "@wxtz/shared" && !spec.startsWith("@wxtz/shared/"));
}

function isForbiddenSchemeOrPathSpec(spec) {
  if (spec.startsWith("/") || spec.includes("\\") || /^[A-Za-z]:/.test(spec)) return true;
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(spec) && !/^node:[a-z0-9_/-]+$/.test(spec);
}

function hasForbiddenQueryOrHash(rawSpec) {
  return rawSpec.startsWith("#") || rawSpec.includes("?") || rawSpec.includes("#");
}

function validateBarrelTargetRel(rootDir, tgt, barrelDir, barrelRel, rel, rawSpec, errors) {
  const tgtRel = toPosixRel(rootDir, tgt);
  if (tgtRel.startsWith("..") || path.isAbsolute(tgtRel) || (barrelDir && tgtRel !== barrelDir && !tgtRel.startsWith(`${barrelDir}/`))) {
    errors.push(`Shared barrel module ${rel} import "${rawSpec}" escapes ${barrelDir || "repository root"}: ${tgtRel} (fail-closed)`);
    return false;
  }
  if (tgtRel === barrelRel) {
    errors.push(`Shared barrel module ${rel} circularly references barrel ${barrelRel} via "${rawSpec}" (fail-closed)`);
    return false;
  }
  return true;
}

function collectLocalImportBindings(rootDir, absPath, rel, body, barrelCtx, errors) {
  const localImports = new Map();
  for (const stmt of body) {
    if (stmt.type !== "ImportDeclaration" || !stmt.source) continue;
    const rawSpec = String(stmt.source.value ?? "");
    if (hasForbiddenQueryOrHash(rawSpec) || isForbiddenSchemeOrPathSpec(rawSpec) || isEscapingSharedSubpath(rawSpec)) {
      errors.push(`Shared barrel module ${rel} uses forbidden module specifier "${rawSpec}" (fail-closed)`);
      continue;
    }
    const spec = stripQueryHash(rawSpec);
    if (spec === "@wxtz/shared") {
      errors.push(`Shared barrel module ${rel} circularly imports bare "@wxtz/shared" (fail-closed)`);
      continue;
    }
    if (isBareDirectoryRelative(spec)) {
      errors.push(`Shared barrel module ${rel} uses bare directory relative import "${spec}" (fail-closed)`);
      continue;
    }
    if (isCrossWorkspaceNonShared(spec)) {
      errors.push(`Shared barrel module ${rel} imports cross-workspace package "${spec}" (fail-closed)`);
      continue;
    }
    if ((stmt.specifiers ?? []).length === 0) {
      errors.push(`Shared barrel module ${rel} uses side-effect import "${rawSpec}" (fail-closed)`);
      continue;
    }
    if (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("@wxtz/shared/")) continue;
    const tgt = resolveLocalModule(rootDir, absPath, spec);
    if (!tgt) {
      errors.push(`Shared barrel module ${rel} has unresolved import from "${spec}" (fail-closed)`);
      continue;
    }
    if (!validateBarrelTargetRel(rootDir, tgt, barrelCtx.barrelDir, barrelCtx.barrelRel, rel, rawSpec, errors)) continue;
    for (const sp of stmt.specifiers ?? []) {
      if (sp.type === "ImportSpecifier") localImports.set(sp.local.name, { tgt, name: getModuleExportName(sp.imported) });
      else if (sp.type === "ImportDefaultSpecifier") localImports.set(sp.local.name, { tgt, name: "default" });
      else if (sp.type === "ImportNamespaceSpecifier") localImports.set(sp.local.name, { tgt, name: "*" });
    }
  }
  return localImports;
}

export function buildSharedBarrelExportMap(rootDir, barrelRel = SHARED_BARREL_REL) {
  const cleanBarrelRel = barrelRel.replace(/\\/g, "/");
  const barrelDir = path.posix.dirname(cleanBarrelRel);
  const barrelAbs = path.resolve(rootDir, cleanBarrelRel);
  if (!isFile(barrelAbs)) {
    return { ok: false, map: new Map(), nsMap: new Map(), errors: [`Missing shared barrel ${cleanBarrelRel} (fail-closed)`] };
  }

  const errors = [];
  const memo = new Map();
  const barrelCtx = { barrelDir: barrelDir === "." ? "" : barrelDir, barrelRel: cleanBarrelRel };
  const addOrigin = (map, name, origin) => {
    if (!name) return;
    if (!map.has(name)) map.set(name, new Set());
    map.get(name).add(origin);
  };
  const collectAllTransitiveOrigins = (entry, tgtRel) => {
    const all = new Set([tgtRel]);
    for (const set of entry.exportsMap.values()) for (const o of set) all.add(o);
    for (const set of entry.nsMap.values()) for (const o of set) all.add(o);
    return all;
  };

  const collectExports = (absPath, visiting) => {
    const emptyEntry = { exportsMap: new Map(), nsMap: new Map() };
    const rel = toPosixRel(rootDir, absPath);
    if (rel.startsWith("..") || path.isAbsolute(rel) || (barrelCtx.barrelDir && rel !== barrelCtx.barrelDir && !rel.startsWith(`${barrelCtx.barrelDir}/`))) {
      errors.push(`Shared barrel target escapes ${barrelCtx.barrelDir || "repository root"}: ${rel} (fail-closed)`);
      return emptyEntry;
    }
    if (visiting.has(rel)) {
      errors.push(`Shared barrel cycle detected at ${rel} (fail-closed)`);
      return emptyEntry;
    }
    if (memo.has(rel)) return memo.get(rel);
    if (!isFile(absPath)) {
      errors.push(`Missing shared barrel module ${rel} (fail-closed)`);
      return emptyEntry;
    }
    const nextVisiting = new Set(visiting);
    nextVisiting.add(rel);
    const rawSrc = fs.readFileSync(absPath, "utf8");
    const scan = scanJsTsModuleSpecifiers(rawSrc, { includeRequire: true, includeTypeOnly: true });
    if (scan.unresolvableDynamicCount > 0) errors.push(`Shared barrel module ${rel} has unresolvable dynamic import(...) (fail-closed)`);
    if (scan.hasLexAnomaly) errors.push(`Shared barrel module ${rel} has syntax/parse error preventing specifier audit (fail-closed)`);
    for (const s of scan.specifiers) {
      if (s.hasEscape || s.isTemplate) errors.push(`Shared barrel module ${rel} uses escaped or template specifier "${s.cleanSpec}" (fail-closed)`);
      if (s.kind === "dynamic" || s.kind === "require") errors.push(`Shared barrel module ${rel} uses forbidden ${s.kind} import "${s.cleanSpec}" (fail-closed)`);
      if (isForbiddenSchemeOrPathSpec(s.cleanSpec)) errors.push(`Shared barrel module ${rel} uses forbidden module specifier "${s.cleanSpec}" (fail-closed)`);
    }
    const parsed = parseJsTsAst(rawSrc, absPath, { sourceType: "module" });
    if (parsed.errors.length > 0) {
      errors.push(`Failed to parse shared barrel module ${rel} (fail-closed)`);
      return emptyEntry;
    }

    const exportsMap = new Map();
    const nsMap = new Map();
    const localImports = collectLocalImportBindings(rootDir, absPath, rel, parsed.program.body, barrelCtx, errors);
    const resolveLocalOrigin = (localName) => {
      const imp = localImports.get(localName);
      if (!imp) return { origins: [rel], nsOrigins: null };
      const tgtRel = toPosixRel(rootDir, imp.tgt);
      const sub = collectExports(imp.tgt, nextVisiting);
      if (imp.name === "*") return { origins: [tgtRel], nsOrigins: collectAllTransitiveOrigins(sub, tgtRel) };
      const origins = imp.name ? sub.exportsMap.get(imp.name) : null;
      const subNs = imp.name ? sub.nsMap.get(imp.name) : null;
      return { origins: origins && origins.size > 0 ? [...origins] : [tgtRel], nsOrigins: subNs ?? null };
    };

    for (const stmt of parsed.program.body) {
      if (stmt.type === "ExportDefaultDeclaration") {
        addOrigin(exportsMap, "default", rel);
      } else if (stmt.type === "ExportAllDeclaration" && stmt.source) {
        const rawSpec = String(stmt.source.value ?? "");
        const spec = stripQueryHash(rawSpec);
        if (
          hasForbiddenQueryOrHash(rawSpec) || isForbiddenSchemeOrPathSpec(rawSpec) || isEscapingSharedSubpath(rawSpec) ||
          spec === "@wxtz/shared" || isBareDirectoryRelative(spec) || isCrossWorkspaceNonShared(spec)
        ) {
          errors.push(`Shared barrel module ${rel} has forbidden export * from "${rawSpec}" (fail-closed)`);
          continue;
        }
        const tgt = resolveLocalModule(rootDir, absPath, spec);
        if (!tgt) {
          errors.push(`Shared barrel module ${rel} has unresolved export * from "${spec}" (fail-closed)`);
          continue;
        }
        if (!validateBarrelTargetRel(rootDir, tgt, barrelCtx.barrelDir, barrelCtx.barrelRel, rel, rawSpec, errors)) continue;
        const sub = collectExports(tgt, nextVisiting);
        const exportedName = getModuleExportName(stmt.exported);
        if (exportedName) {
          const tgtRel = toPosixRel(rootDir, tgt);
          addOrigin(exportsMap, exportedName, tgtRel);
          nsMap.set(exportedName, collectAllTransitiveOrigins(sub, tgtRel));
        } else {
          for (const [name, origins] of sub.exportsMap) {
            if (name !== "default") for (const origin of origins) addOrigin(exportsMap, name, origin);
          }
          for (const [name, nsOrigins] of sub.nsMap) {
            if (name !== "default") nsMap.set(name, new Set([...(nsMap.get(name) ?? []), ...nsOrigins]));
          }
        }
      } else if (stmt.type === "ExportNamedDeclaration") {
        if (stmt.source) {
          const rawSpec = String(stmt.source.value ?? "");
          const spec = stripQueryHash(rawSpec);
          if (hasForbiddenQueryOrHash(rawSpec) || isForbiddenSchemeOrPathSpec(rawSpec) || isEscapingSharedSubpath(rawSpec)) {
            errors.push(`Shared barrel module ${rel} has forbidden re-export from "${rawSpec}" (fail-closed)`);
            continue;
          }
          const tgt =
            spec === "@wxtz/shared" || isBareDirectoryRelative(spec) || isCrossWorkspaceNonShared(spec)
              ? null
              : resolveLocalModule(rootDir, absPath, spec);
          if (!tgt) {
            errors.push(`Shared barrel module ${rel} has unresolved re-export from "${spec}" (fail-closed)`);
            continue;
          }
          if (!validateBarrelTargetRel(rootDir, tgt, barrelCtx.barrelDir, barrelCtx.barrelRel, rel, rawSpec, errors)) continue;
          const sub = collectExports(tgt, nextVisiting);
          for (const sp of stmt.specifiers ?? []) {
            const localName = getModuleExportName(sp.local);
            const exportedName = getModuleExportName(sp.exported);
            const origins = localName ? sub.exportsMap.get(localName) : null;
            if (!origins || origins.size === 0) {
              errors.push(`Shared barrel module ${rel} re-exports unresolvable symbol "${String(localName ?? "")}" from "${spec}" (fail-closed)`);
              continue;
            }
            for (const origin of origins) addOrigin(exportsMap, exportedName, origin);
            const subNs = localName ? sub.nsMap.get(localName) : null;
            if (subNs && exportedName) nsMap.set(exportedName, new Set([...(nsMap.get(exportedName) ?? []), ...subNs]));
          }
        } else {
          const decl = stmt.declaration;
          if (decl?.type === "VariableDeclaration") {
            for (const item of decl.declarations ?? []) collectPatternBindings(item.id, (n) => addOrigin(exportsMap, n, rel));
          } else if (decl?.id?.name) addOrigin(exportsMap, decl.id.name, rel);
          else if (decl) errors.push(`Shared barrel module ${rel} has unsupported export declaration "${decl.type}" (fail-closed)`);
          for (const sp of stmt.specifiers ?? []) {
            const exportedName = getModuleExportName(sp.exported);
            const resolved = resolveLocalOrigin(getModuleExportName(sp.local));
            for (const origin of resolved.origins) addOrigin(exportsMap, exportedName, origin);
            if (resolved.nsOrigins && exportedName) {
              nsMap.set(exportedName, new Set([...(nsMap.get(exportedName) ?? []), ...resolved.nsOrigins]));
            }
          }
        }
      }
    }
    const result = { exportsMap, nsMap };
    memo.set(rel, result);
    return result;
  };

  const rootEntry = collectExports(barrelAbs, new Set());
  return { ok: errors.length === 0, map: rootEntry.exportsMap, nsMap: rootEntry.nsMap, errors: [...new Set(errors)] };
}

function collectReferencedBareSharedOrigins(abs, src, barrelMap, barrelNsMap) {
  const parsed = parseJsTsAst(src, abs, { sourceType: "module" });
  if (parsed.errors.length > 0) return [];
  const referenced = new Set();
  for (const stmt of parsed.program.body) {
    const isImp = stmt.type === "ImportDeclaration" && stmt.source;
    const isExp = stmt.type === "ExportNamedDeclaration" && stmt.source;
    if (!isImp && !isExp) continue;
    if (stripQueryHash(String(stmt.source.value ?? "")) !== "@wxtz/shared") continue;
    for (const sp of stmt.specifiers ?? []) {
      const symName = isImp && sp.type === "ImportSpecifier"
        ? getModuleExportName(sp.imported)
        : isExp && sp.type === "ExportSpecifier" ? getModuleExportName(sp.local) : null;
      if (!symName) continue;
      for (const o of barrelNsMap.get(symName) ?? barrelMap.get(symName) ?? []) referenced.add(o);
    }
  }
  return [...referenced];
}

function auditBareSharedImports(rel, abs, src, scan, barrelState, tier1Set, allowedImports, errors) {
  const bareSpecs = scan.specifiers.filter((s) => s.cleanSpec === "@wxtz/shared");
  if (bareSpecs.length === 0) return;
  if (!barrelState.loaded) {
    barrelState.loaded = true;
    const built = buildSharedBarrelExportMap(barrelState.rootDir, barrelState.barrelRel);
    barrelState.map = built.map;
    barrelState.nsMap = built.nsMap;
    barrelState.errors = built.errors;
  }
  if (barrelState.errors.length > 0) errors.push(...barrelState.errors);

  const parsed = parseJsTsAst(src, abs, { sourceType: "module" });
  if (parsed.errors.length > 0) {
    errors.push(`Tier-1 file ${rel} has syntax/parse error preventing bare "@wxtz/shared" audit (fail-closed)`);
    return;
  }

  const auditedSourceStarts = new Set();
  for (const stmt of parsed.program.body) {
    const isImp = stmt.type === "ImportDeclaration" && stmt.source;
    const isExp = stmt.type === "ExportNamedDeclaration" && stmt.source;
    if (!isImp && !isExp) continue;
    const rawSpec = String(stmt.source.value ?? "");
    if (stripQueryHash(rawSpec) !== "@wxtz/shared") continue;
    auditedSourceStarts.add(stmt.source.start);
    if (rawSpec !== "@wxtz/shared") {
      errors.push(`Tier-1 file ${rel} uses non-canonical bare "${rawSpec}" specifier (fail-closed)`);
      continue;
    }
    const specifiers = stmt.specifiers ?? [];
    if (specifiers.length === 0) {
      errors.push(`Tier-1 file ${rel} uses bare "@wxtz/shared" side-effect import (fail-closed)`);
      continue;
    }
    for (const sp of specifiers) {
      const symName = isImp && sp.type === "ImportSpecifier"
        ? getModuleExportName(sp.imported)
        : isExp && sp.type === "ExportSpecifier"
          ? getModuleExportName(sp.local)
          : null;
      if (!symName) {
        errors.push(`Tier-1 file ${rel} uses non-named bare "@wxtz/shared" specifier (${sp.type}) (fail-closed)`);
        continue;
      }
      const origins = barrelState.map.get(symName);
      if (!origins || origins.size === 0) {
        errors.push(`Tier-1 file ${rel} imports unresolvable symbol "${symName}" from bare "@wxtz/shared" barrel (fail-closed)`);
      } else if (origins.size > 1) {
        errors.push(`Tier-1 file ${rel} imports ambiguous symbol "${symName}" from bare "@wxtz/shared" barrel (${[...origins].sort().join(", ")}) (fail-closed)`);
      } else {
        const toVerify = barrelState.nsMap.get(symName) ?? origins;
        for (const targetRel of [...toVerify].sort()) {
          if (!tier1Set.has(targetRel) && !allowedImports.has(targetRel)) {
            errors.push(`Tier-1 file ${rel} imports unlisted local sidecar ${targetRel} via bare "@wxtz/shared" (${symName}) — audit it into COVERED_FILES or TIER1_ALLOWED_SUPPORT_IMPORTS`);
          }
        }
      }
    }
  }
  for (const s of bareSpecs) {
    if (!auditedSourceStarts.has(s.tokenStart)) {
      errors.push(`Tier-1 file ${rel} uses unsupported bare "@wxtz/shared" ${s.kind} import (fail-closed)`);
    }
    if (s.hasEscape || s.isTemplate) {
      errors.push(`Tier-1 file ${rel} uses escaped or template bare "@wxtz/shared" specifier (fail-closed)`);
    }
  }
}

export function checkTier1Sidecars(rootDir, rootFiles, allowedImports = new Set(), opts = {}) {
  const scanModuleSpecifiers = opts.scanModuleSpecifiers ?? scanJsTsModuleSpecifiers;
  const barrelState = {
    rootDir, barrelRel: opts.sharedBarrelRel ?? SHARED_BARREL_REL,
    loaded: false, map: new Map(), nsMap: new Map(), errors: [],
  };
  const errors = [];
  const tier1Set = new Set(rootFiles);
  const filesToScan = opts.filesToScan ?? rootFiles;
  for (const rel of [...new Set(filesToScan)].sort()) {
    if (!MODULE_FILE_RE.test(rel)) continue;
    const abs = path.join(rootDir, rel);
    if (!isFile(abs)) {
      errors.push(`Missing Tier-1 covered file: ${rel} (fail-closed)`);
      continue;
    }
    const fromWs = workspaceOwnerOfRel(rel);
    const src = fs.readFileSync(abs, "utf8");
    const scan = scanModuleSpecifiers(src, { includeRequire: true, includeTypeOnly: true });
    if (scan.unresolvableDynamicCount > 0) errors.push(`Tier-1 file ${rel} has unresolvable dynamic import(...) (fail-closed)`);
    if (scan.hasLexAnomaly) errors.push(`Tier-1 file ${rel} has syntax/parse error preventing module specifier audit (fail-closed)`);
    for (const s of scan.specifiers) {
      const rawSpec = String(s.cookedSpec ?? s.cleanSpec ?? "");
      const spec = s.cleanSpec;
      if (spec === "@wxtz/shared") continue;
      if (s.hasEscape || s.isTemplate) {
        errors.push(`Tier-1 file ${rel} uses escaped or template module specifier "${rawSpec}" (fail-closed)`);
        continue;
      }
      if (rawSpec !== spec || hasForbiddenQueryOrHash(rawSpec)) {
        errors.push(`Tier-1 file ${rel} uses forbidden module specifier "${rawSpec}" (fail-closed)`);
        continue;
      }
      if (isEscapingSharedSubpath(spec)) {
        errors.push(`Tier-1 file ${rel} uses escaping "@wxtz/shared" subpath "${spec}" (fail-closed)`);
        continue;
      }
      if (isBareDirectoryRelative(spec)) {
        errors.push(`Tier-1 file ${rel} uses bare directory relative import "${spec}" (fail-closed)`);
        continue;
      }
      if (isCrossWorkspaceNonShared(spec)) {
        errors.push(`Tier-1 file ${rel} imports cross-workspace package "${spec}" outside "@wxtz/shared" (fail-closed)`);
        continue;
      }
      if (isForbiddenSchemeOrPathSpec(spec)) {
        errors.push(`Tier-1 file ${rel} uses forbidden module specifier "${spec}" (fail-closed)`);
        continue;
      }
      if (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("@wxtz/shared/")) continue;
      const resolved = resolveLocalModule(rootDir, abs, spec);
      if (!resolved) {
        errors.push(`Tier-1 file ${rel} has unresolved relative import "${spec}" (fail-closed)`);
        continue;
      }
      const targetRel = toPosixRel(rootDir, resolved);
      if (targetRel.startsWith("..") || path.isAbsolute(targetRel)) {
        errors.push(`Tier-1 file ${rel} import "${spec}" escapes repository root: ${targetRel} (fail-closed)`);
        continue;
      }
      if ((spec.startsWith("./") || spec.startsWith("../")) && fromWs && workspaceOwnerOfRel(targetRel) !== fromWs) {
        errors.push(`Tier-1 file ${rel} relative import "${spec}" crosses workspace boundary (${fromWs} -> ${targetRel}) (fail-closed)`);
        continue;
      }
      if (!tier1Set.has(targetRel) && !allowedImports.has(targetRel)) {
        errors.push(`Tier-1 file ${rel} imports unlisted local sidecar ${targetRel} — audit it into COVERED_FILES or TIER1_ALLOWED_SUPPORT_IMPORTS`);
      }
    }
    auditBareSharedImports(rel, abs, src, scan, barrelState, tier1Set, allowedImports, errors);
  }
  return [...new Set(errors)];
}

export function collectSidecarScanFiles(rootDir, rootFiles, opts = {}) {
  const transitivePrefixes = opts.transitivePrefixes ?? [];
  if (transitivePrefixes.length === 0) return [...rootFiles];
  const unrelated = opts.unrelatedHubImports ?? new Set();
  const scanModuleSpecifiers = opts.scanModuleSpecifiers ?? scanJsTsModuleSpecifiers;
  let barrelBuilt = null;
  const seen = new Set(rootFiles);
  const queue = [...rootFiles];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (!MODULE_FILE_RE.test(rel) || rel === SHARED_BARREL_REL) continue;
    const abs = path.join(rootDir, rel);
    if (!isFile(abs)) continue;
    const src = fs.readFileSync(abs, "utf8");
    const { specifiers } = scanModuleSpecifiers(src, { includeRequire: true, includeTypeOnly: true });
    let hasBareShared = false;
    const candidateRels = [];
    for (const s of specifiers) {
      const spec = s.cleanSpec;
      if (spec === "@wxtz/shared") { hasBareShared = true; continue; }
      if (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("@wxtz/shared/")) continue;
      const resolved = resolveLocalModule(rootDir, abs, spec);
      if (resolved) candidateRels.push(toPosixRel(rootDir, resolved));
    }
    if (hasBareShared) {
      if (!barrelBuilt) barrelBuilt = buildSharedBarrelExportMap(rootDir, opts.sharedBarrelRel ?? SHARED_BARREL_REL);
      candidateRels.push(...collectReferencedBareSharedOrigins(abs, src, barrelBuilt.map, barrelBuilt.nsMap));
    }
    for (const targetRel of candidateRels) {
      if (seen.has(targetRel) || targetRel === SHARED_BARREL_REL || targetRel.includes("/__tests__/") || targetRel.includes("/__repro__/")) continue;
      if (unrelated.has(targetRel)) continue;
      if (transitivePrefixes.some((prefix) => targetRel.startsWith(prefix))) {
        seen.add(targetRel);
        queue.push(targetRel);
      }
    }
  }
  return [...seen].sort();
}

export function collectEffectiveCoveredFiles(rootDir, modelRelDir, rootFiles, opts = {}) {
  const seen = new Set(rootFiles);
  const mutantsDir = path.join(rootDir, modelRelDir, "mutants");
  if (fs.existsSync(mutantsDir)) {
    for (const f of fs.readdirSync(mutantsDir).sort()) {
      if (f.endsWith(".cfg") || f.endsWith(".tla")) seen.add(`${modelRelDir}/mutants/${f}`);
    }
  }
  const transitivePrefixes = opts.transitivePrefixes ?? [];
  if (transitivePrefixes.length > 0) {
    const unrelated = opts.unrelatedHubImports ?? new Set();
    const scanModuleSpecifiers = opts.scanModuleSpecifiers ?? scanJsTsModuleSpecifiers;
    const queue = [...rootFiles];
    while (queue.length > 0) {
      const rel = queue.shift();
      if (!MODULE_FILE_RE.test(rel)) continue;
      const abs = path.join(rootDir, rel);
      if (!isFile(abs)) continue;
      const { specifiers } = scanModuleSpecifiers(fs.readFileSync(abs, "utf8"), { includeRequire: true, includeTypeOnly: true });
      for (const s of specifiers) {
        const spec = s.cleanSpec;
        if (!spec.startsWith("./") && !spec.startsWith("../") && spec !== "@wxtz/shared" && !spec.startsWith("@wxtz/shared/")) continue;
        const resolved = resolveLocalModule(rootDir, abs, spec);
        if (!resolved) continue;
        const targetRel = toPosixRel(rootDir, resolved);
        if (seen.has(targetRel) || targetRel.includes("/__tests__/") || targetRel.includes("/__repro__/")) continue;
        if (unrelated.has(targetRel)) continue;
        if (transitivePrefixes.some((prefix) => targetRel.startsWith(prefix))) {
          seen.add(targetRel);
          queue.push(targetRel);
        }
      }
    }
  }
  return [...seen].sort();
}

export function runSanySyntaxCheck(rootDir, config, opts = {}) {
  const specPath = opts.specPath ?? path.join(rootDir, config.modelRelDir, config.specFilename);
  if (!isFile(specPath)) {
    return { ok: false, skipped: false, errors: [`Missing TLA+ spec: ${toPosixRel(rootDir, specPath)}`], output: "" };
  }
  const delimErrors = [...checkTlaClosingDelimiter(specPath, config.specFilename)];
  const mutantsDir = path.join(path.dirname(specPath), "mutants");
  const mutantTlaPaths = [];
  if (fs.existsSync(mutantsDir) && fs.statSync(mutantsDir).isDirectory()) {
    for (const f of fs.readdirSync(mutantsDir).sort()) {
      if (!f.endsWith(".tla")) continue;
      const absMutant = path.join(mutantsDir, f);
      if (!isFile(absMutant)) continue;
      delimErrors.push(...checkTlaClosingDelimiter(absMutant, `Mutant spec '${f}'`));
      mutantTlaPaths.push(absMutant);
    }
  }
  if (delimErrors.length > 0) return { ok: false, skipped: false, errors: delimErrors, output: "" };
  const toolchain = findFormalToolchain(opts.toolchainRootDir ?? rootDir, {
    expectedSha256: config.tlaSha256 ?? DEFAULT_TLA_SHA256,
  });
  if (!toolchain.available || !toolchain.javaBin || !toolchain.tlaJar) {
    const msg = "Formal TLA+ toolchain (.tools/formal/tla2tools.jar + Java >= 11) unavailable for SANY syntax check";
    return { ok: false, skipped: false, errors: [msg], output: "" };
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-sany-${config.slug}-`));
  try {
    fs.copyFileSync(specPath, path.join(workDir, config.specFilename));
    for (const mp of mutantTlaPaths) fs.copyFileSync(mp, path.join(workDir, path.basename(mp)));
    const targets = [
      { filename: config.specFilename, moduleName: config.moduleName },
      ...mutantTlaPaths.map((mp) => ({ filename: path.basename(mp), moduleName: path.basename(mp).replace(/\.tla$/, "") })),
    ];
    const errors = [];
    const outputs = [];
    for (const target of targets) {
      const res = spawnSync(toolchain.javaBin, ["-cp", toolchain.tlaJar, "tla2sany.SANY", target.filename], {
        cwd: workDir, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 30_000,
      });
      const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
      outputs.push(output);
      if (res.status !== 0) errors.push(`SANY exited with status ${res.status} on ${target.filename}`);
      if (SANY_ERROR_RE.test(output)) errors.push(`SANY reported TLA+ syntax/semantic error in ${target.filename}`);
      if (!new RegExp(`Semantic processing of module ${target.moduleName}\\b`).test(output)) {
        errors.push(`SANY did not complete semantic processing of module ${target.moduleName}`);
      }
    }
    return { ok: errors.length === 0, skipped: false, errors, output: outputs.join("\n") };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function checkSkillSyncParity(rootDir, config, opts = {}) {
  const skillPath = path.join(rootDir, config.skillRel);
  if (!fs.existsSync(skillPath)) return [`Missing ${config.skillRel}`];
  const src = fs.readFileSync(skillPath, "utf8");
  const errors = [];
  if (RETIRED_SKILL_SYNC_RE.test(src)) {
    errors.push(`${config.skillRel} contains retired SYNC_COMMIT / SYNC_COVERED_SHA256 metadata`);
  }
  for (const rel of opts.coveredFiles ?? config.coveredFiles) {
    if (!src.includes(`\`${rel}\``)) errors.push(`COVERED_FILES entry missing from ${config.skillRel}: \`${rel}\``);
  }
  return errors;
}

export function evaluateFormalDrift(config, opts = {}) {
  const rootDir = opts.rootDir ?? config.rootDir;
  const rootFiles = opts.coveredFiles ?? config.coveredFiles;
  const effectiveCoveredFiles = collectEffectiveCoveredFiles(rootDir, config.modelRelDir, rootFiles, {
    transitivePrefixes: config.transitiveCoveredPrefixes,
    unrelatedHubImports: config.unrelatedHubImports,
    scanModuleSpecifiers: config.scanModuleSpecifiers,
  });
  const allowedImports = config.tier1AllowedSupportImports ?? new Set();
  const filesToScan = collectSidecarScanFiles(rootDir, rootFiles, {
    transitivePrefixes: config.transitiveCoveredPrefixes,
    unrelatedHubImports: config.unrelatedHubImports,
    scanModuleSpecifiers: config.scanModuleSpecifiers,
  });
  const sidecarMismatches = checkTier1Sidecars(rootDir, rootFiles, allowedImports, {
    scanModuleSpecifiers: config.scanModuleSpecifiers,
    filesToScan,
  });
  const cfgValidation = validateFormalConfigs(rootDir, config, {
    coveredFiles: rootFiles,
    targetMutant: opts.targetMutant ?? null,
  });
  const constantMismatches = config.checkConstants ? config.checkConstants(rootDir) : [];
  const skillMismatches = checkSkillSyncParity(rootDir, config, { coveredFiles: rootFiles });
  const sany = opts.skipSany
    ? { ok: true, skipped: true, errors: [], output: "" }
    : runSanySyntaxCheck(rootDir, config, { specPath: cfgValidation.specPath, toolchainRootDir: opts.toolchainRootDir });
  const ok = Boolean(
    sidecarMismatches.length === 0 && constantMismatches.length === 0 && cfgValidation.ok && skillMismatches.length === 0 && sany.ok,
  );
  return {
    ok, hasDrift: !ok, effectiveCoveredFiles, sidecarMismatches, constantMismatches,
    cfgMismatches: cfgValidation.errors, cfgValidation, skillMismatches, sany,
  };
}

export function collectDriftErrors(drift) {
  return [
    ...(drift.sidecarMismatches ?? []), ...(drift.constantMismatches ?? []), ...(drift.skillMismatches ?? []),
    ...(drift.cfgValidation?.errors ?? drift.cfgMismatches ?? []), ...(drift.sany?.errors ?? []),
  ];
}

export function printDriftReport(config, opts = {}) {
  const report = evaluateFormalDrift(config, opts);
  console.log(
    `\n=== ${config.moduleName} Structural Drift & Syntax Check (${report.effectiveCoveredFiles.length} covered files) ===`,
  );
  for (const e of report.sidecarMismatches) console.error(`[SIDECAR] ${e}`);
  for (const e of report.constantMismatches) console.error(`[PARITY] ${e}`);
  for (const e of report.skillMismatches) console.error(`[PARITY] ${e}`);
  for (const e of report.cfgValidation.errors) console.error(`[CONFIG] ${e}`);
  for (const e of report.sany.errors) console.error(`[SANY] ${e}`);
  if (!report.sany.ok && report.sany.output) console.error(report.sany.output);
  if (report.ok) {
    console.log("Clean: covered files present, sidecar/barrel AST boundary intact, config/SKILL parity ok, and SANY passed.");
  }
  return report;
}

function makeCheckResult(overrides) {
  return {
    ok: false, cfgOnly: false, driftOnly: false, drift: null, validation: null,
    mainPassed: false, main: null, mutants: [], errors: [], ...overrides,
  };
}

function commonTlcRunOpts(config, toolchain, validation) {
  return {
    javaBin: toolchain.javaBin, tlaJar: toolchain.tlaJar, specPath: validation.specPath, specFilename: config.specFilename,
    timeoutMs: config.tlcTimeoutMs ?? 120_000, maxBuffer: config.tlcMaxBuffer ?? 16 * 1024 * 1024,
  };
}

function evaluateMainModel(config, toolchain, validation, opts, log, logErr, errors) {
  log(`\n=== Main Model (${config.mainCfgFilename}) ===`);
  const run = runTlcIsolated({ ...commonTlcRunOpts(config, toolchain, validation), cfgPath: validation.mainCfgPath, label: `${config.slug}-main` });
  const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
  const statsStr = formatTlcStats(run);
  const vacuous = Boolean(states && states.distinct === 0);
  const mainPassed = Boolean(run.status === 0 && modelCompletedOk && !deadlock && !syntaxOrSemanticErr && violatedInvs.length === 0 && states && states.distinct > 0);
  const mainResult = { passed: mainPassed, status: run.status, violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed, output: run.output };
  if (mainPassed) {
    log(`  [PASS] All ${validation.mainInvariants.length} invariants hold, 0 deadlocks [${statsStr}]`);
  } else {
    const reason = syntaxOrSemanticErr || run.status === 150 || run.status === 151
      ? `TLA+ syntax/semantic/config error (exit=${run.status})`
      : deadlock || run.status === 11
        ? "Deadlock reached"
        : vacuous
          ? "Vacuous state space (0 distinct states)"
          : violatedInvs.length > 0 ? `violated ${violatedInvs.join(", ")}` : `unexpected TLC termination (exit=${run.status})`;
    logErr(`  [FAIL] ${config.mainCfgFilename}: ${reason} [${statsStr}]`);
    if (opts.showTrace || syntaxOrSemanticErr) logErr(run.output);
    errors.push(`Main model failed: ${reason}`);
  }
  return { mainPassed, mainResult };
}

function evaluateMutants(config, toolchain, validation, opts, log, logErr, errors) {
  const commonRun = commonTlcRunOpts(config, toolchain, validation);
  const mutantResults = [];
  const targetFiles = opts.onlyMutant
    ? validation.mutantFiles.filter((f) => f === `${opts.onlyMutant}.cfg` || f === opts.onlyMutant)
    : validation.mutantFiles;
  if (opts.onlyMutant && targetFiles.length === 0) {
    const msg = `--mutant '${opts.onlyMutant}' matched 0 mutant configs in ${toPosixRel(opts.rootDir, validation.mutantsDir)}`;
    logErr(`  [FAIL] ${msg}`);
    errors.push(msg);
  }
  log(`\n=== Mutants (${targetFiles.length}) ===`);
  for (const file of targetFiles) {
    const name = file.replace(/\.cfg$/, "");
    const mutantTlaPath = path.join(validation.mutantsDir, `${name}.tla`);
    const expected = config.mutantExpectations[name] ?? [];
    const run = runTlcIsolated({
      ...commonRun, cfgPath: path.join(validation.mutantsDir, file),
      label: `${config.slug}-mutant-${name}`, mutantTlaPath: fs.existsSync(mutantTlaPath) ? mutantTlaPath : null,
    });
    const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
    const statsStr = states ? `${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}` : `exit=${run.status}`;
    const { caught, reason } = evaluateMutantTlcRun(run, expected);
    mutantResults.push({
      name, passed: caught, status: run.status, violatedInvs, expected,
      deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed, output: run.output,
    });
    if (caught) log(`  [PASS] ${name}: caught (${violatedInvs.join(", ")}) [${statsStr}]`);
    else {
      logErr(`  [FAIL] ${name}: ${reason} [${statsStr}]`);
      if (opts.showTrace || syntaxOrSemanticErr) logErr(run.output);
      errors.push(`Mutant ${name} failed: ${reason}`);
    }
  }
  return mutantResults;
}

export function runFormalCheck(config, opts = {}) {
  const rootDir = opts.rootDir ?? config.rootDir;
  const silent = Boolean(opts.silent);
  const hasMutantOpt = opts.onlyMutant !== undefined && opts.onlyMutant !== null;
  const onlyMutant = hasMutantOpt ? String(opts.onlyMutant).trim() : null;
  const log = (...m) => { if (!silent) console.log(...m); };
  const logErr = (...m) => { if (!silent) console.error(...m); };

  if (hasMutantOpt && !onlyMutant) {
    const msg = "--mutant requires a non-empty mutant config name";
    logErr(`[CLI] ${msg}`);
    return makeCheckResult({ cfgOnly: Boolean(opts.cfgOnly), driftOnly: Boolean(opts.driftOnly), errors: [msg] });
  }
  if (opts.mainOnly && onlyMutant) {
    const msg = "--main-only cannot be combined with --mutant";
    logErr(`[CLI] ${msg}`);
    return makeCheckResult({ cfgOnly: Boolean(opts.cfgOnly), driftOnly: Boolean(opts.driftOnly), errors: [msg] });
  }

  if (opts.driftOnly) {
    const drift = silent
      ? evaluateFormalDrift(config, { rootDir, targetMutant: onlyMutant })
      : printDriftReport(config, { rootDir, targetMutant: onlyMutant });
    if (!drift.ok) {
      logErr(
        `\n[FAIL] Formal ${config.slug} structural drift/syntax check failed. Reconcile COVERED_FILES, sidecar imports, ${config.modelRelDir}/${config.specFilename}, and ${config.skillRel}.`,
      );
    }
    return makeCheckResult({ ok: drift.ok, driftOnly: true, drift, validation: drift.cfgValidation, errors: collectDriftErrors(drift) });
  }
  const validation = validateFormalConfigs(rootDir, config, { targetMutant: onlyMutant });
  if (!validation.ok) {
    for (const e of validation.errors) logErr(`[CONFIG] ${e}`);
    return makeCheckResult({ cfgOnly: Boolean(opts.cfgOnly), validation, errors: [...validation.errors] });
  }
  if (opts.cfgOnly) {
    log(`[cfg-only] Validated ${config.specFilename}, ${config.mainCfgFilename} (${validation.mainInvariants.length} invariants), and ${validation.mutantFiles.length} mutant configs.`);
    return makeCheckResult({ ok: true, cfgOnly: true, validation });
  }
  const expectedSha256 = config.tlaSha256 ?? DEFAULT_TLA_SHA256;
  const toolchain = findFormalToolchain(rootDir, { expectedSha256 });
  if (!toolchain.available) {
    const hint = `Run \`node scripts/formal/${config.scriptName} --bootstrap-only\` first.`;
    const errMsg = !toolchain.javaBin
      ? `Java >= 11 not found. ${hint}`
      : !toolchain.tlaJar
        ? `Missing ${path.join(rootDir, ".tools/formal/tla2tools.jar")}. ${hint}`
        : `tla2tools.jar SHA-256 mismatch (expected ${expectedSha256}, actual ${toolchain.jarSha256}).`;
    logErr(`[toolchain] ${errMsg}`);
    return makeCheckResult({ validation, errors: [errMsg] });
  }
  log(`[toolchain] Java: ${toolchain.javaSource}\n[toolchain] TLC:  ${DEFAULT_TLA_RELEASE_TAG} (sha256:${toolchain.jarSha256.slice(0, 12)}...)`);
  const drift = silent ? evaluateFormalDrift(config, { rootDir }) : printDriftReport(config, { rootDir });
  const errors = [];
  if (!drift.sany.ok) return makeCheckResult({ drift, validation, errors: [...drift.sany.errors] });
  if (!drift.ok) {
    if (opts.allowDrift) {
      logErr("[WARN] --allow-drift active; proceeding with TLC for iterative modeling ONLY (NOT valid for gate pass).");
    } else {
      logErr(`[FAIL] Structural model/sidecar/config drift detected — refusing to exit 0 until ${config.specFilename} and ${config.skillRel} are reconciled.`);
      errors.push(...collectDriftErrors(drift));
    }
  }
  const { mainPassed, mainResult } = onlyMutant
    ? { mainPassed: true, mainResult: null }
    : evaluateMainModel(config, toolchain, validation, opts, log, logErr, errors);
  const mutantResults = opts.mainOnly
    ? []
    : evaluateMutants(config, toolchain, validation, { ...opts, rootDir, onlyMutant }, log, logErr, errors);
  const modelOk = (onlyMutant ? true : mainPassed) && mutantResults.every((m) => m.passed);
  return makeCheckResult({
    ok: errors.length === 0 && modelOk,
    drift,
    validation,
    mainPassed,
    main: mainResult,
    mutants: mutantResults,
    errors,
  });
}

export function parseFormalCliArgs(argv) {
  const options = {
    "bootstrap-only": { type: "boolean", default: false },
    "cfg-only": { type: "boolean", default: false },
    "drift-only": { type: "boolean", default: false },
    "allow-drift": { type: "boolean", default: false },
    "main-only": { type: "boolean", default: false },
    trace: { type: "boolean", default: false },
    mutant: { type: "string" },
  };
  const { values } = parseArgs({ args: argv, options, strict: true, allowPositionals: false });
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

export async function runFormalCli(config, argv = process.argv.slice(2)) {
  const cli = parseFormalCliArgs(argv);
  if (cli.bootstrapOnly) {
    try {
      await bootstrapFormalToolchain(config.rootDir);
      console.log("[bootstrap] Toolchain ready.");
      return 0;
    } catch (err) {
      console.error(`[bootstrap] FAILED: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
  return runFormalCheck(config, cli).ok ? 0 : 1;
}

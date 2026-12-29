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

const CFG_SECTION_RE =
  /^\s*(?:SPECIFICATION|INIT|NEXT|CONSTANTS?|PROPERTIES|PROPERTY|SYMMETRY|VIEW|CONSTRAINTS?|ACTION_CONSTRAINTS?|CHECK_DEADLOCK|POSTCONDITION|ALIAS|INVARIANT|INVARIANTS)\b/;
const QUERY_OR_HASH_RE = /[?#][\s\S]*$/;
const MODULE_FILE_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/;
const SANY_ERROR_RE =
  /(?:Semantic errors:|Fatal errors|Lexical error|Was expecting|Parsing or semantic analysis failed|\*\*\*\s*Errors:|Exception in thread)/i;
const TLC_ERROR_RE =
  /(?:Semantic errors:|Fatal errors|Lexical error|Was expecting|Parsing or semantic analysis failed|\*\*\*\s*Errors:|Exception in thread|TLC threw an unexpected exception|Error:\s+TLC threw|Evaluating assumption .* failed)/i;
const RETIRED_SKILL_SYNC_RE = /\b(?:SYNC_COMMIT|SYNC_COVERED_SHA256)\b/;

export function lexTlaComments(src) {
  let out = "";
  let i = 0;
  let depth = 0;
  let inString = false;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (depth === 0) {
      if (inString) {
        if (ch === "\\" && i + 1 < src.length) { out += `${ch}${next}`; i += 2; continue; }
        if (ch === '"' || ch === "\n" || ch === "\r") inString = false;
        out += ch;
        i += 1;
        continue;
      }
      if (ch === '"') { inString = true; out += ch; i += 1; continue; }
      if (ch === "\\" && next === "*") {
        i += 2;
        while (i < src.length && src[i] !== "\n" && src[i] !== "\r") i += 1;
        continue;
      }
      if (ch === "(" && next === "*") { depth = 1; out += "  "; i += 2; continue; }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "(" && next === "*") { depth += 1; out += "  "; i += 2; }
    else if (ch === "*" && next === ")") { depth -= 1; out += "  "; i += 2; }
    else { out += ch === "\n" || ch === "\r" ? ch : " "; i += 1; }
  }
  return { stripped: out, unclosedBlockComment: depth > 0 };
}

export function stripTlaComments(src) {
  return lexTlaComments(src).stripped;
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
  const { stripped, unclosedBlockComment } = lexTlaComments(rawSrc);
  if (unclosedBlockComment) {
    return [`${displayName} contains unclosed (* ... *) block comment`];
  }
  const rawLines = rawSrc.split(/\r?\n/);
  const strippedLines = stripped.split(/\r?\n/);
  let closingIdx = -1;
  let sameLineTrailing = "";
  for (let i = 0; i < strippedLines.length; i += 1) {
    const m = (strippedLines[i] ?? "").match(/^\s*={4,}(.*)$/);
    if (m) {
      closingIdx = i;
      sameLineTrailing = (m[1] ?? "").trim();
      break;
    }
  }
  if (closingIdx < 0) return [`${displayName} missing closing ==== module delimiter`];
  if (sameLineTrailing.length > 0) {
    return [`${displayName} contains trailing content after closing ====: ${sameLineTrailing.slice(0, 80)}`];
  }
  const trailing = rawLines.slice(closingIdx + 1).join("\n").trim();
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

export function readInvariantsFromCfg(cfgPath) {
  if (!fs.existsSync(cfgPath)) return [];
  const { stripped, unclosedBlockComment } = lexTlaComments(fs.readFileSync(cfgPath, "utf8"));
  if (unclosedBlockComment) return [];
  const invs = [];
  let inBlock = false;
  for (const line of stripped.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const singleM = trimmed.match(/^INVARIANT\s+(\w+)$/);
    if (singleM) { invs.push(singleM[1]); inBlock = false; continue; }
    const blockM = trimmed.match(/^INVARIANTS(?:\s+(.*))?$/);
    if (blockM) {
      inBlock = true;
      for (const tok of (blockM[1] ?? "").trim().split(/\s+/)) if (/^\w+$/.test(tok)) invs.push(tok);
      continue;
    }
    if (CFG_SECTION_RE.test(trimmed)) { inBlock = false; continue; }
    if (inBlock) for (const tok of trimmed.split(/\s+/)) if (/^\w+$/.test(tok)) invs.push(tok);
  }
  return [...new Set(invs)];
}

function readSpecFromCfg(cfgPath) {
  if (!fs.existsSync(cfgPath)) return null;
  const { stripped, unclosedBlockComment } = lexTlaComments(fs.readFileSync(cfgPath, "utf8"));
  if (unclosedBlockComment) return null;
  for (const line of stripped.split(/\r?\n/)) {
    const m = line.trim().match(/^SPECIFICATION\s+(\w+)$/);
    if (m) return m[1];
  }
  return null;
}

function collectDefinedTlaOperators(specPath) {
  if (!specPath || !isFile(specPath)) return null;
  const stripped = stripTlaComments(fs.readFileSync(specPath, "utf8"));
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
  if (targetMutant !== null && targetMutant !== undefined) {
    const cleanTarget = String(targetMutant).trim();
    if (!cleanTarget) {
      errors.push("--mutant requires a non-empty mutant config name");
      return { ok: false, files: [], errors };
    }
    const matched = allCfgFiles.filter((f) => f === `${cleanTarget}.cfg` || f === cleanTarget);
    if (matched.length === 0) errors.push(`--mutant '${cleanTarget}' matched 0 mutant configs in ${displayDir}`);
    for (const cfgFile of matched) {
      const name = cfgFile.replace(/\.cfg$/, "");
      const mutantTla = path.join(mutantsDir, `${name}.tla`);
      if (isFile(mutantTla)) errors.push(...checkTlaClosingDelimiter(mutantTla, `Mutant spec '${name}.tla'`));
    }
    if (!opts.validateAll) {
      return { ok: errors.length === 0, files: matched, errors };
    }
  }
  for (const cfgFile of allCfgFiles) {
    const name = cfgFile.replace(/\.cfg$/, "");
    if (!Object.hasOwn(mutantExpectations, name)) {
      errors.push(`Unregistered mutant config '${cfgFile}' in ${displayDir}`);
    }
  }
  for (const tlaFile of allTlaFiles) {
    const name = tlaFile.replace(/\.tla$/, "");
    if (!Object.hasOwn(mutantExpectations, name)) {
      errors.push(`Orphan mutant spec '${tlaFile}' without registered mutant expectation in ${displayDir}`);
    }
    errors.push(...checkTlaClosingDelimiter(path.join(mutantsDir, tlaFile), `Mutant spec '${tlaFile}'`));
  }
  const presentNames = new Set(allCfgFiles.map((f) => f.replace(/\.cfg$/, "")));
  for (const [expectedName, expectedInvs] of Object.entries(mutantExpectations)) {
    if (!presentNames.has(expectedName)) {
      errors.push(`Missing required mutant config '${expectedName}.cfg' in ${displayDir}`);
      continue;
    }
    if (!Array.isArray(expectedInvs) || expectedInvs.length === 0) {
      errors.push(`Mutant expectation '${expectedName}' must declare >= 1 target invariant`);
      continue;
    }
    const cfgAbs = path.join(mutantsDir, `${expectedName}.cfg`);
    if (lexTlaComments(fs.readFileSync(cfgAbs, "utf8")).unclosedBlockComment) {
      errors.push(`Mutant config '${expectedName}.cfg' contains unclosed (* ... *) block comment`);
    }
    const mutantInvs = readInvariantsFromCfg(cfgAbs);
    for (const inv of expectedInvs) {
      if (!mutantInvs.includes(inv)) errors.push(`Mutant config '${expectedName}.cfg' missing expected invariant '${inv}'`);
    }
    const specIdent = readSpecFromCfg(cfgAbs);
    if (specIdent && mainDefs && !mainDefs.has(specIdent) && !isFile(path.join(mutantsDir, `${expectedName}.tla`))) {
      errors.push(`Mutant config '${expectedName}.cfg' declares SPECIFICATION ${specIdent} absent from main spec, but '${expectedName}.tla' is missing`);
    }
  }
  if (allCfgFiles.length === 0) errors.push(`No mutant .cfg files found in ${displayDir}`);
  return { ok: errors.length === 0, files: allCfgFiles, errors };
}

export function validateFormalConfigs(rootDir, config, opts = {}) {
  const modelDir = path.join(rootDir, config.modelRelDir);
  const specPath = path.join(modelDir, config.specFilename);
  const mainCfgPath = path.join(modelDir, config.mainCfgFilename);
  const mutantsDir = path.join(modelDir, "mutants");
  const coveredFiles = opts.coveredFiles ?? config.coveredFiles ?? [];
  const errors = [];
  if (!isFile(specPath)) {
    errors.push(`Missing TLA+ spec: ${toPosixRel(rootDir, specPath)}`);
  } else {
    errors.push(...checkTlaClosingDelimiter(specPath, config.specFilename));
  }
  let mainInvariants = [];
  if (!isFile(mainCfgPath)) {
    errors.push(`Missing main config: ${toPosixRel(rootDir, mainCfgPath)}`);
  } else {
    if (lexTlaComments(fs.readFileSync(mainCfgPath, "utf8")).unclosedBlockComment) {
      errors.push(`${config.mainCfgFilename} contains unclosed (* ... *) block comment`);
    }
    mainInvariants = readInvariantsFromCfg(mainCfgPath);
    errors.push(...validateMainInvariants(config.mainCfgFilename, config.requiredMainInvariants, mainInvariants));
  }
  for (const rel of coveredFiles) {
    if (!isFile(path.join(rootDir, rel))) {
      errors.push(`Missing covered file: ${rel} (fail-closed)`);
    }
  }
  const mutantValidation = validateMutantConfigs(mutantsDir, config.mutantExpectations, opts.targetMutant ?? null, {
    displayDir: toPosixRel(rootDir, mutantsDir),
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
  const base = spec === "@wxtz/shared"
    ? path.join(rootDir, SHARED_BARREL_REL)
    : spec.startsWith("@wxtz/shared/")
      ? path.join(rootDir, "packages/shared/src", spec.slice("@wxtz/shared/".length))
      : path.resolve(path.dirname(fromAbs), spec);
  if (spec !== "@wxtz/shared" && spec.endsWith("/")) {
    return [path.join(base, "index.ts"), path.join(base, "index.mts"), path.join(base, "index.js")].find(isFile) ?? null;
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

function isBareDirectoryRelative(spec) {
  if (spec === "." || spec === "..") return true;
  if (!spec.startsWith("./") && !spec.startsWith("../")) return false;
  const parts = spec.split("/").filter((p) => p.length > 0);
  return parts.length === 0 || parts.every((p) => p === "." || p === "..");
}

function isCrossWorkspaceNonShared(spec) {
  return spec === "@wxtz" || (spec.startsWith("@wxtz/") && spec !== "@wxtz/shared" && !spec.startsWith("@wxtz/shared/"));
}

function hasForbiddenQueryOrHash(rawSpec) {
  return rawSpec.startsWith("#") || rawSpec.includes("?") || rawSpec.includes("#");
}

function collectLocalImportBindings(rootDir, absPath, rel, body, errors) {
  const localImports = new Map();
  for (const stmt of body) {
    if (stmt.type !== "ImportDeclaration" || !stmt.source) continue;
    const rawSpec = String(stmt.source.value ?? "");
    if (hasForbiddenQueryOrHash(rawSpec)) {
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
    if (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("@wxtz/shared/")) continue;
    const tgt = resolveLocalModule(rootDir, absPath, spec);
    if (!tgt) {
      errors.push(`Shared barrel module ${rel} has unresolved import from "${spec}" (fail-closed)`);
      continue;
    }
    for (const sp of stmt.specifiers ?? []) {
      if (sp.type === "ImportSpecifier") localImports.set(sp.local.name, { tgt, name: getModuleExportName(sp.imported) });
      else if (sp.type === "ImportDefaultSpecifier") localImports.set(sp.local.name, { tgt, name: "default" });
      else if (sp.type === "ImportNamespaceSpecifier") localImports.set(sp.local.name, { tgt, name: "*" });
    }
  }
  return localImports;
}

export function buildSharedBarrelExportMap(rootDir, barrelRel = SHARED_BARREL_REL) {
  const barrelAbs = path.resolve(rootDir, barrelRel);
  if (!isFile(barrelAbs)) return { ok: false, map: new Map(), errors: [`Missing shared barrel ${barrelRel} (fail-closed)`] };

  const errors = [];
  const memo = new Map();
  const addOrigin = (map, name, origin) => {
    if (!name) return;
    if (!map.has(name)) map.set(name, new Set());
    map.get(name).add(origin);
  };

  const collectExports = (absPath, visiting) => {
    const rel = toPosixRel(rootDir, absPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      errors.push(`Shared barrel target escapes repository root: ${rel} (fail-closed)`);
      return new Map();
    }
    if (visiting.has(rel)) return new Map();
    if (memo.has(rel)) return memo.get(rel);
    if (!isFile(absPath)) {
      errors.push(`Missing shared barrel module ${rel} (fail-closed)`);
      return new Map();
    }
    const nextVisiting = new Set(visiting);
    nextVisiting.add(rel);
    const parsed = parseJsTsAst(fs.readFileSync(absPath, "utf8"), absPath, { sourceType: "module" });
    if (parsed.errors.length > 0) {
      errors.push(`Failed to parse shared barrel module ${rel} (fail-closed)`);
      return new Map();
    }

    const exportsMap = new Map();
    const localImports = collectLocalImportBindings(rootDir, absPath, rel, parsed.program.body, errors);
    const resolveLocalOrigin = (localName) => {
      const imp = localImports.get(localName);
      if (!imp) return [rel];
      const tgtRel = toPosixRel(rootDir, imp.tgt);
      if (imp.name === "*") return [tgtRel];
      const origins = imp.name ? collectExports(imp.tgt, nextVisiting).get(imp.name) : null;
      return origins && origins.size > 0 ? [...origins] : [tgtRel];
    };

    for (const stmt of parsed.program.body) {
      if (stmt.type === "ExportDefaultDeclaration") {
        addOrigin(exportsMap, "default", rel);
      } else if (stmt.type === "ExportAllDeclaration" && stmt.source) {
        const rawSpec = String(stmt.source.value ?? "");
        const spec = stripQueryHash(rawSpec);
        if (hasForbiddenQueryOrHash(rawSpec) || spec === "@wxtz/shared" || isBareDirectoryRelative(spec) || isCrossWorkspaceNonShared(spec)) {
          errors.push(`Shared barrel module ${rel} has forbidden export * from "${rawSpec}" (fail-closed)`);
          continue;
        }
        const tgt = resolveLocalModule(rootDir, absPath, spec);
        if (!tgt) {
          errors.push(`Shared barrel module ${rel} has unresolved export * from "${spec}" (fail-closed)`);
          continue;
        }
        const exportedName = getModuleExportName(stmt.exported);
        if (exportedName) addOrigin(exportsMap, exportedName, toPosixRel(rootDir, tgt));
        else {
          for (const [name, origins] of collectExports(tgt, nextVisiting)) {
            if (name !== "default") for (const origin of origins) addOrigin(exportsMap, name, origin);
          }
        }
      } else if (stmt.type === "ExportNamedDeclaration") {
        if (stmt.source) {
          const rawSpec = String(stmt.source.value ?? "");
          const spec = stripQueryHash(rawSpec);
          if (hasForbiddenQueryOrHash(rawSpec)) {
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
          const sub = collectExports(tgt, nextVisiting);
          for (const sp of stmt.specifiers ?? []) {
            const localName = getModuleExportName(sp.local);
            const origins = localName ? sub.get(localName) : null;
            if (!origins || origins.size === 0) {
              errors.push(`Shared barrel module ${rel} re-exports unresolvable symbol "${String(localName ?? "")}" from "${spec}" (fail-closed)`);
              continue;
            }
            for (const origin of origins) addOrigin(exportsMap, getModuleExportName(sp.exported), origin);
          }
        } else {
          const decl = stmt.declaration;
          if (decl?.type === "VariableDeclaration") {
            for (const item of decl.declarations ?? []) collectPatternBindings(item.id, (n) => addOrigin(exportsMap, n, rel));
          } else if (decl?.id?.name) addOrigin(exportsMap, decl.id.name, rel);
          else if (decl) errors.push(`Shared barrel module ${rel} has unsupported export declaration "${decl.type}" (fail-closed)`);
          for (const sp of stmt.specifiers ?? []) {
            for (const origin of resolveLocalOrigin(getModuleExportName(sp.local))) {
              addOrigin(exportsMap, getModuleExportName(sp.exported), origin);
            }
          }
        }
      }
    }
    memo.set(rel, exportsMap);
    return exportsMap;
  };

  const map = collectExports(barrelAbs, new Set());
  return { ok: errors.length === 0, map, errors };
}

function auditBareSharedImports(rel, abs, src, scan, barrelState, tier1Set, allowedImports, errors) {
  const bareSpecs = scan.specifiers.filter((s) => s.cleanSpec === "@wxtz/shared");
  if (bareSpecs.length === 0) return;
  if (!barrelState.loaded) {
    barrelState.loaded = true;
    const built = buildSharedBarrelExportMap(barrelState.rootDir, barrelState.barrelRel);
    barrelState.map = built.map;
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
        const targetRel = [...origins][0];
        if (!tier1Set.has(targetRel) && !allowedImports.has(targetRel)) {
          errors.push(`Tier-1 file ${rel} imports unlisted local sidecar ${targetRel} via bare "@wxtz/shared" (${symName}) — audit it into COVERED_FILES or TIER1_ALLOWED_SUPPORT_IMPORTS`);
        }
      }
    }
  }
  for (const s of bareSpecs) {
    if (!auditedSourceStarts.has(s.tokenStart)) {
      errors.push(`Tier-1 file ${rel} uses unsupported bare "@wxtz/shared" ${s.kind} import (fail-closed)`);
    }
  }
}

export function checkTier1Sidecars(rootDir, rootFiles, allowedImports = new Set(), opts = {}) {
  const scanModuleSpecifiers = opts.scanModuleSpecifiers ?? scanJsTsModuleSpecifiers;
  const barrelState = { rootDir, barrelRel: opts.sharedBarrelRel ?? SHARED_BARREL_REL, loaded: false, map: new Map(), errors: [] };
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
    const src = fs.readFileSync(abs, "utf8");
    const scan = scanModuleSpecifiers(src, { includeRequire: true, includeTypeOnly: true });
    if (scan.unresolvableDynamicCount > 0) errors.push(`Tier-1 file ${rel} has unresolvable dynamic import(...) (fail-closed)`);
    if (scan.hasLexAnomaly) errors.push(`Tier-1 file ${rel} has syntax/parse error preventing module specifier audit (fail-closed)`);
    for (const s of scan.specifiers) {
      const rawSpec = String(s.cookedSpec ?? s.cleanSpec ?? "");
      const spec = s.cleanSpec;
      if (spec === "@wxtz/shared") continue;
      if (rawSpec !== spec || hasForbiddenQueryOrHash(rawSpec)) {
        errors.push(`Tier-1 file ${rel} uses forbidden module specifier "${rawSpec}" (fail-closed)`);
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
      if (spec.startsWith("/") || spec.startsWith("file:") || spec.startsWith(".\\") || spec.startsWith("..\\")) {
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
      if (!tier1Set.has(targetRel) && !allowedImports.has(targetRel)) {
        errors.push(`Tier-1 file ${rel} imports unlisted local sidecar ${targetRel} — audit it into COVERED_FILES or TIER1_ALLOWED_SUPPORT_IMPORTS`);
      }
    }
    auditBareSharedImports(rel, abs, src, scan, barrelState, tier1Set, allowedImports, errors);
  }
  return [...new Set(errors)];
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
  const filesToScan =
    config.transitiveCoveredPrefixes && config.transitiveCoveredPrefixes.length > 0
      ? [...rootFiles, ...effectiveCoveredFiles.filter((rel) => rel !== SHARED_BARREL_REL)]
      : rootFiles;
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
  const mainPassed = Boolean(run.status === 0 && modelCompletedOk && !deadlock && !syntaxOrSemanticErr && violatedInvs.length === 0);
  const mainResult = { passed: mainPassed, status: run.status, violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed, output: run.output };
  if (mainPassed) {
    log(`  [PASS] All ${validation.mainInvariants.length} invariants hold, 0 deadlocks [${statsStr}]`);
  } else {
    const reason = syntaxOrSemanticErr || run.status === 150 || run.status === 151
      ? `TLA+ syntax/semantic/config error (exit=${run.status})`
      : deadlock || run.status === 11
        ? "Deadlock reached"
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

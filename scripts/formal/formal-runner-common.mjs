import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { lexJsTs, parseJsTsAst, scanJsTsModuleSpecifiers } from "../audit/js-lexer.mjs";
import { TLA_JAR_SHA256, findFormalToolchain, findJavaInDir, parseJavaMajorVersion, resolveFormalJava } from "./java-locator.mjs";

export const DEFAULT_JDK_VERSION_TAG = "jdk-21.0.5+11";
export const DEFAULT_TLA_RELEASE_TAG = "v1.7.4";
export const DEFAULT_TLA_DOWNLOAD_URL = `https://github.com/tlaplus/tlaplus/releases/download/${DEFAULT_TLA_RELEASE_TAG}/tla2tools.jar`;
export const DEFAULT_TLA_SHA256 = TLA_JAR_SHA256;
export const SHARED_BARREL_REL = "packages/shared/src/index.ts";

const CFG_SECTION_RE =
  /^\s*(?:SPECIFICATION|INIT|NEXT|CONSTANTS?|PROPERTIES|PROPERTY|SYMMETRY|VIEW|CONSTRAINTS?|ACTION_CONSTRAINTS?|CHECK_DEADLOCK|POSTCONDITION|ALIAS|INVARIANT|INVARIANTS)\b/;
const QUERY_OR_HASH_RE = /[?#][\s\S]*$/;
const MODULE_FILE_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/;
const NON_SOURCE_COVERED_RE = /\.(?:tla|cfg|mmd)$/;
const TLA_CLOSING_DELIM_RE = /^={4,}[ \t]*$/m;
const SANY_ERROR_RE =
  /(?:Semantic errors:|Fatal errors|Lexical error|Was expecting|Parsing or semantic analysis failed|\*\*\*\s*Errors:|Exception in thread|Aborted)/i;
const TLC_ERROR_RE =
  /Semantic errors:|Lexical error|Was expecting|Parsing or semantic analysis failed|Exception in thread|TLC threw an unexpected exception/i;

export const tier2Rule = (id, description, check) => Object.freeze({ id, description, check });
export const tier2Shell = (file, invariants) => Object.freeze({ file, invariants: Object.freeze(invariants) });

export function inOrder(code, markers) {
  let pos = 0;
  for (const m of markers) {
    if (typeof m === "string") {
      const idx = code.indexOf(m, pos);
      if (idx < 0) return false;
      pos = idx + m.length;
    } else {
      const match = m.exec(code.slice(pos));
      if (!match) return false;
      pos += match.index + Math.max(1, match[0].length);
    }
  }
  return true;
}

export function sliceBetween(code, startMarker, endMarker) {
  const start = code.indexOf(startMarker);
  if (start < 0) return "";
  const end = endMarker ? code.indexOf(endMarker, start + startMarker.length) : -1;
  return end > start ? code.slice(start, end) : code.slice(start);
}

export function stripTlaComments(src) {
  return src.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\\\*[^\n]*/g, "");
}

export function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function isFile(filePath) {
  return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
}

function toPosixRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).replace(/\\/g, "/");
}

function stripQueryHash(spec) {
  return spec.replace(QUERY_OR_HASH_RE, "");
}

function filterSourceCoveredFiles(files) {
  return files.filter((f) => !NON_SOURCE_COVERED_RE.test(f) && path.posix.basename(f) !== "README.md");
}

function gitText(rootDir, args) {
  return execFileSync("git", args, { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function formatTlcStats(run) {
  const { states, elapsed } = run.parsed;
  return states ? `${states.generated} generated, ${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}` : `exit=${run.status}`;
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
  const tlaJar = path.join(toolsDir, "tla2tools.jar");
  const jdkTag = opts.jdkVersionTag ?? DEFAULT_JDK_VERSION_TAG;
  const tlaTag = opts.tlaReleaseTag ?? DEFAULT_TLA_RELEASE_TAG;
  const expectedSha256 = opts.expectedSha256 ?? DEFAULT_TLA_SHA256;

  const existingJava = resolveFormalJava(rootDir);
  let javaBin = existingJava.ok ? existingJava.bin : null;
  let javaSource = existingJava.ok ? existingJava.source ?? `JDK ${existingJava.major}` : null;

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

  if (!fs.existsSync(tlaJar)) {
    console.log(`[bootstrap] Downloading pinned tla2tools.jar (${tlaTag})...`);
    await downloadFile(opts.tlaDownloadUrl ?? DEFAULT_TLA_DOWNLOAD_URL, tlaJar);
  }
  const actualHash = sha256File(tlaJar);
  if (actualHash !== expectedSha256) {
    throw new Error(`tla2tools.jar SHA-256 mismatch!\n  expected: ${expectedSha256}\n  actual:   ${actualHash}\nDelete ${tlaJar} and retry.`);
  }
  console.log(`[toolchain] Java: ${javaSource}\n[toolchain] TLC:  ${tlaTag} (sha256:${actualHash.slice(0, 12)}...)`);
  return { javaBin, javaSource, tlaJar, jarSha256: actualHash };
}

export function readInvariantsFromCfg(cfgPath) {
  if (!fs.existsSync(cfgPath)) return [];
  const raw = stripTlaComments(fs.readFileSync(cfgPath, "utf8"));
  const invs = [];
  let inBlock = false;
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
    if (CFG_SECTION_RE.test(trimmed)) { inBlock = false; continue; }
    if (inBlock) for (const tok of trimmed.split(/\s+/)) if (/^\w+$/.test(tok)) invs.push(tok);
  }
  return [...new Set(invs)];
}

export function makeSingleInvariantCfg(baseCfgPath, invName, outPath) {
  const kept = [];
  let skippingBlock = false;
  for (const line of fs.readFileSync(baseCfgPath, "utf8").split(/\r?\n/)) {
    if (/^\s*INVARIANT\s+/.test(line)) { skippingBlock = false; continue; }
    if (/^\s*INVARIANTS\b/.test(line)) { skippingBlock = true; continue; }
    if (skippingBlock) {
      if (CFG_SECTION_RE.test(line)) { skippingBlock = false; kept.push(line); }
      continue;
    }
    kept.push(line);
  }
  kept.push(`INVARIANT ${invName}`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${kept.join("\n")}\n`, "utf8");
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
  const errors = [];
  if (!fs.existsSync(mutantsDir) || !fs.statSync(mutantsDir).isDirectory()) {
    return { ok: false, files: [], errors: [`Missing mutants directory: ${displayDir}`] };
  }
  const allCfgFiles = fs.readdirSync(mutantsDir).filter((f) => f.endsWith(".cfg")).sort();
  if (targetMutant) {
    const matched = allCfgFiles.filter((f) => f === `${targetMutant}.cfg` || f === targetMutant);
    if (matched.length === 0) errors.push(`--mutant '${targetMutant}' matched 0 mutant configs in ${displayDir}`);
    return { ok: errors.length === 0, files: matched, errors };
  }
  const presentNames = new Set(allCfgFiles.map((f) => f.replace(/\.cfg$/, "")));
  for (const [expectedName, expectedInvs] of Object.entries(mutantExpectations)) {
    if (!presentNames.has(expectedName)) {
      errors.push(`Missing required mutant config '${expectedName}.cfg' in ${displayDir}`);
      continue;
    }
    if (opts.checkMutantTla !== false) {
      const mutantTla = path.join(mutantsDir, `${expectedName}.tla`);
      if (fs.existsSync(mutantTla) && !TLA_CLOSING_DELIM_RE.test(fs.readFileSync(mutantTla, "utf8"))) {
        errors.push(`Mutant spec '${expectedName}.tla' missing closing ==== module delimiter`);
      }
      const mutantInvs = readInvariantsFromCfg(path.join(mutantsDir, `${expectedName}.cfg`));
      for (const inv of expectedInvs) {
        if (!mutantInvs.includes(inv)) errors.push(`Mutant config '${expectedName}.cfg' missing expected invariant '${inv}'`);
      }
    }
  }
  if (allCfgFiles.length === 0) errors.push(`No mutant .cfg files found in ${displayDir}`);
  return { ok: errors.length === 0, files: allCfgFiles, errors };
}

export function validateFormalConfigs(rootDir, config) {
  const modelDir = path.join(rootDir, config.modelRelDir);
  const specPath = path.join(modelDir, config.specFilename);
  const mainCfgPath = path.join(modelDir, config.mainCfgFilename);
  const mutantsDir = path.join(modelDir, "mutants");
  const errors = [];
  if (!isFile(specPath)) errors.push(`Missing TLA+ spec: ${toPosixRel(rootDir, specPath)}`);
  let mainInvariants = [];
  if (!isFile(mainCfgPath)) {
    errors.push(`Missing main config: ${toPosixRel(rootDir, mainCfgPath)}`);
  } else {
    mainInvariants = readInvariantsFromCfg(mainCfgPath);
    errors.push(...validateMainInvariants(config.mainCfgFilename, config.requiredMainInvariants, mainInvariants));
  }
  const mutantValidation = validateMutantConfigs(mutantsDir, config.mutantExpectations, null, {
    displayDir: toPosixRel(rootDir, mutantsDir),
    checkMutantTla: config.checkMutantTla !== false,
  });
  errors.push(...mutantValidation.errors);
  return { ok: errors.length === 0, errors, specPath, mainCfgPath, mutantsDir, mainInvariants, mutantFiles: mutantValidation.files };
}

export function parseTlcOutput(output) {
  const violatedInvs = [...output.matchAll(/Error:\s+Invariant\s+(\w+)\s+is\s+violated\./g)].map((m) => m[1]);
  const deadlock = /Error:\s+Deadlock reached\./.test(output);
  const syntaxOrSemanticErr = TLC_ERROR_RE.test(output);
  const modelCompletedOk = /Model checking completed\. No error has been found\./.test(output);
  const statesMatch = output.match(/(\d+)\s+states generated,\s+(\d+)\s+distinct states found/);
  const states = statesMatch ? { generated: Number(statesMatch[1]), distinct: Number(statesMatch[2]) } : null;
  const elapsed = output.match(/Finished in\s+(.+?)\s+at/)?.[1] ?? null;
  return { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed };
}

export function runTlcIsolated({
  javaBin,
  tlaJar,
  specPath,
  specFilename,
  cfgPath,
  label,
  mutantTlaPath = null,
  timeoutMs = 120_000,
  maxBuffer = 16 * 1024 * 1024,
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
    const args = ["-XX:+UseParallelGC", "-cp", tlaJar, "tlc2.TLC", "-workers", "auto", "-cleanup", "-metadir", metaDir, "-config", "run.cfg", runSpecName];
    const res = spawnSync(javaBin, args, { cwd: workDir, encoding: "utf8", maxBuffer, timeout: timeoutMs });
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    return { status: res.status, output, parsed: parseTlcOutput(output) };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function resolveLocalModule(rootDir, fromAbs, spec) {
  const base = spec.startsWith("@wxtz/shared/")
    ? path.join(rootDir, "packages/shared/src", spec.slice("@wxtz/shared/".length))
    : path.resolve(path.dirname(fromAbs), spec);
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
    `${base}.ts`, `${base}.mts`, `${base}.cts`,
    `${base}.js`, `${base}.mjs`, `${base}.cjs`,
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

function collectLocalImportBindings(rootDir, absPath, rel, body, errors) {
  const localImports = new Map();
  for (const stmt of body) {
    if (stmt.type !== "ImportDeclaration" || !stmt.source) continue;
    const spec = stripQueryHash(String(stmt.source.value ?? ""));
    if (spec === "@wxtz/shared") {
      errors.push(`Shared barrel module ${rel} circularly imports bare "@wxtz/shared" (fail-closed)`);
      continue;
    }
    if (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("@wxtz/shared/")) continue;
    const tgt = resolveLocalModule(rootDir, absPath, spec);
    if (!tgt) continue;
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
        const spec = stripQueryHash(String(stmt.source.value ?? ""));
        if (spec === "@wxtz/shared") {
          errors.push(`Shared barrel module ${rel} circularly re-exports bare "@wxtz/shared" (fail-closed)`);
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
          const spec = stripQueryHash(String(stmt.source.value ?? ""));
          const tgt = spec === "@wxtz/shared" ? null : resolveLocalModule(rootDir, absPath, spec);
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

export function checkTier1Sidecars(rootDir, rootFiles, allowedImports, opts = {}) {
  const scanModuleSpecifiers = opts.scanModuleSpecifiers ?? scanJsTsModuleSpecifiers;
  const barrelState = { rootDir, barrelRel: opts.sharedBarrelRel ?? SHARED_BARREL_REL, loaded: false, map: new Map(), errors: [] };
  const errors = [];
  const tier1Set = new Set(rootFiles);
  for (const rel of [...rootFiles].sort()) {
    if (!MODULE_FILE_RE.test(rel)) continue;
    const abs = path.join(rootDir, rel);
    if (!isFile(abs)) continue;
    const src = fs.readFileSync(abs, "utf8");
    const scan = scanModuleSpecifiers(src, { includeRequire: true, includeTypeOnly: true });
    if (scan.unresolvableDynamicCount > 0) errors.push(`Tier-1 file ${rel} has unresolvable dynamic import(...) (fail-closed)`);
    if (scan.hasLexAnomaly) errors.push(`Tier-1 file ${rel} has syntax/parse error preventing module specifier audit (fail-closed)`);
    for (const s of scan.specifiers) {
      const spec = s.cleanSpec;
      if (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("@wxtz/shared/")) continue;
      const resolved = resolveLocalModule(rootDir, abs, spec);
      if (!resolved) { errors.push(`Tier-1 file ${rel} has unresolved relative import "${spec}" (fail-closed)`); continue; }
      const targetRel = toPosixRel(rootDir, resolved);
      if (!tier1Set.has(targetRel) && !allowedImports.has(targetRel)) {
        errors.push(`Tier-1 file ${rel} imports unlisted local sidecar ${targetRel} — audit it into COVERED_FILES or TIER1_ALLOWED_SUPPORT_IMPORTS`);
      }
    }
    auditBareSharedImports(rel, abs, src, scan, barrelState, tier1Set, allowedImports, errors);
  }
  return [...new Set(errors)];
}

export function checkTier2ShellGuards(rootDir, tier2ShellGuards) {
  const checkedFiles = tier2ShellGuards.map((entry) => entry.file).sort();
  const failures = [];
  for (const entry of tier2ShellGuards) {
    const abs = path.join(rootDir, entry.file);
    if (!isFile(abs)) { failures.push(`${entry.file}: missing Tier-2 shell file`); continue; }
    const { codeNoComments } = lexJsTs(fs.readFileSync(abs, "utf8"));
    for (const inv of entry.invariants) {
      if (!inv.check(codeNoComments)) failures.push(`${entry.file} [${inv.id}]: ${inv.description}`);
    }
  }
  return { ok: failures.length === 0, checkedFiles, failures };
}

export function collectEffectiveCoveredFiles(rootDir, modelRelDir, rootFiles, opts = {}) {
  const includeMutantTla = opts.includeMutantTla !== false;
  const seen = new Set(rootFiles);
  const mutantsDir = path.join(rootDir, modelRelDir, "mutants");
  if (fs.existsSync(mutantsDir)) {
    for (const f of fs.readdirSync(mutantsDir).sort()) {
      if (f.endsWith(".cfg") || (includeMutantTla && f.endsWith(".tla"))) seen.add(`${modelRelDir}/mutants/${f}`);
    }
  }
  return [...seen].sort();
}

export function computeCoveredFilesHash(rootDir, effectiveCoveredFiles) {
  const hash = crypto.createHash("sha256");
  for (const rel of [...effectiveCoveredFiles].sort()) {
    const abs = path.join(rootDir, rel);
    hash.update(isFile(abs) ? `${rel}\0${sha256File(abs)}\n` : `${rel}\0MISSING\n`);
  }
  return hash.digest("hex");
}

export function runSanySyntaxCheck(rootDir, config, opts = {}) {
  const specPath = opts.specPath ?? path.join(rootDir, config.modelRelDir, config.specFilename);
  if (!isFile(specPath)) return { ok: false, skipped: false, errors: [`Missing TLA+ spec: ${toPosixRel(rootDir, specPath)}`], output: "" };
  const specLines = fs.readFileSync(specPath, "utf8").split(/\r?\n/);
  let closingIdx = -1;
  for (let i = specLines.length - 1; i >= 0; i -= 1) if (/^={4,}[ \t]*$/.test(specLines[i] ?? "")) { closingIdx = i; break; }
  if (closingIdx < 0) return { ok: false, skipped: false, errors: [`${config.specFilename} missing closing ==== module delimiter`], output: "" };
  const trailing = specLines.slice(closingIdx + 1).join("\n").trim();
  if (trailing.length > 0) {
    return { ok: false, skipped: false, errors: [`${config.specFilename} contains trailing content after closing ====: ${trailing.slice(0, 80)}`], output: "" };
  }
  const toolchain = findFormalToolchain(opts.toolchainRootDir ?? rootDir, { expectedSha256: config.tlaSha256 ?? DEFAULT_TLA_SHA256 });
  if (!toolchain.available || !toolchain.javaBin || !toolchain.tlaJar) {
    return { ok: false, skipped: false, errors: ["Formal TLA+ toolchain (.tools/formal/tla2tools.jar + Java >= 11) unavailable for SANY syntax check"], output: "" };
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-sany-${config.slug}-`));
  try {
    fs.copyFileSync(specPath, path.join(workDir, config.specFilename));
    const res = spawnSync(toolchain.javaBin, ["-cp", toolchain.tlaJar, "tla2sany.SANY", config.specFilename], {
      cwd: workDir, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 30_000,
    });
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const errors = [];
    if (res.status !== 0) errors.push(`SANY exited with status ${res.status}`);
    if (SANY_ERROR_RE.test(output)) errors.push(`SANY reported TLA+ syntax/semantic error in ${config.specFilename}`);
    if (!new RegExp(`Semantic processing of module ${config.moduleName}`).test(output)) {
      errors.push(`SANY did not complete semantic processing of module ${config.moduleName}`);
    }
    return { ok: errors.length === 0, skipped: false, errors, output };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function checkSkillSyncParity(rootDir, config, syncCommit = config.syncCommit, opts = {}) {
  const skillPath = path.join(rootDir, config.skillRel);
  if (!fs.existsSync(skillPath)) return [`Missing ${config.skillRel}`];
  const src = fs.readFileSync(skillPath, "utf8");
  const errors = [];
  const m = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COMMIT\*\*[:：]\s*`([0-9a-f]{7,40})`/m);
  if (!m) {
    errors.push(`Could not parse anchored \`- **SYNC_COMMIT**：\\\`<hash>\\\`\` from ${config.skillRel}`);
  } else if (opts.skipGit) {
    if (m[1] !== syncCommit) errors.push(`SYNC_COMMIT mismatch: ${config.scriptName}="${syncCommit}" vs SKILL.md="${m[1]}" — keep both synchronized`);
  } else {
    try {
      const resolvedScript = gitText(rootDir, ["rev-parse", "--verify", `${syncCommit}^{commit}`]);
      const resolvedSkill = gitText(rootDir, ["rev-parse", "--verify", `${m[1]}^{commit}`]);
      if (resolvedScript !== resolvedSkill) {
        errors.push(`SYNC_COMMIT mismatch: ${config.scriptName}="${syncCommit}" (${resolvedScript.slice(0, 12)}) vs SKILL.md="${m[1]}" (${resolvedSkill.slice(0, 12)}) — keep both synchronized`);
      }
    } catch (err) {
      errors.push(`SYNC_COMMIT git resolution failed (script="${syncCommit}", SKILL.md="${m[1]}"): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : config.syncCoveredSha256;
  if (typeof syncCoveredSha256 !== "string" || !/^[0-9a-f]{64}$/.test(syncCoveredSha256)) {
    errors.push(`SYNC_COVERED_SHA256 is missing or invalid ("${String(syncCoveredSha256 ?? "")}") — refusing fail-open`);
  } else {
    const hm = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COVERED_SHA256\*\*[:：]\s*`([0-9a-f]{64})`/m);
    if (!hm) errors.push(`Could not parse anchored \`- **SYNC_COVERED_SHA256**：\\\`<sha256>\\\`\` from ${config.skillRel}`);
    else if (hm[1] !== syncCoveredSha256) {
      errors.push(`SYNC_COVERED_SHA256 mismatch: ${config.scriptName}="${syncCoveredSha256.slice(0, 12)}" vs SKILL.md="${hm[1].slice(0, 12)}" — keep both synchronized`);
    }
  }
  if (config.verifyListedFilesInSkill !== false) {
    for (const rel of opts.coveredFiles ?? config.coveredFiles) {
      if (!src.includes(`\`${rel}\``)) errors.push(`COVERED_FILES entry missing from ${config.skillRel}: \`${rel}\``);
    }
    for (const entry of config.tier2ShellGuards) {
      if (!src.includes(`\`${entry.file}\``)) errors.push(`TIER2_SHELL_GUARDS entry missing from ${config.skillRel}: \`${entry.file}\``);
    }
  }
  return errors;
}

function readGitDriftState(rootDir, syncCommit, effectiveCoveredFiles) {
  try {
    gitText(rootDir, ["merge-base", "--is-ancestor", syncCommit, "HEAD"]);
    const committedDiff = gitText(rootDir, ["diff", "--stat", `${syncCommit}..HEAD`, "--", ...effectiveCoveredFiles]);
    const workingDiff = gitText(rootDir, ["status", "--short", "--", ...effectiveCoveredFiles]);
    const sourceFiles = filterSourceCoveredFiles(effectiveCoveredFiles);
    const revOut = sourceFiles.length > 0 ? gitText(rootDir, ["rev-list", "--oneline", `${syncCommit}..HEAD`, "--", ...sourceFiles]) : "";
    return { committedDiff, workingDiff, staleSyncCommits: revOut ? revOut.split(/\r?\n/).filter(Boolean) : [], gitError: null };
  } catch (err) {
    return { committedDiff: "", workingDiff: "", staleSyncCommits: [], gitError: err instanceof Error ? err.message : String(err) };
  }
}

export function evaluateFormalDrift(config, opts = {}) {
  const rootDir = opts.rootDir ?? config.rootDir;
  const syncCommit = opts.syncCommit ?? config.syncCommit;
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : config.syncCoveredSha256;
  const rootFiles = opts.coveredFiles ?? config.coveredFiles;
  const effectiveCoveredFiles = collectEffectiveCoveredFiles(rootDir, config.modelRelDir, rootFiles, {
    includeMutantTla: config.includeMutantTla !== false,
  });
  const actualCoveredSha256 = computeCoveredFilesHash(rootDir, effectiveCoveredFiles);
  const coveredHashMatched = Boolean(syncCoveredSha256) && actualCoveredSha256 === syncCoveredSha256;
  const sidecarMismatches = checkTier1Sidecars(rootDir, rootFiles, config.tier1AllowedSupportImports, {
    scanModuleSpecifiers: config.scanModuleSpecifiers,
  });
  const tier2Report = checkTier2ShellGuards(rootDir, config.tier2ShellGuards);
  const cfgValidation = validateFormalConfigs(rootDir, config);
  const constantMismatches = config.checkConstants ? config.checkConstants(rootDir) : [];
  const skillMismatches = checkSkillSyncParity(rootDir, config, syncCommit, { skipGit: opts.skipGit, syncCoveredSha256, coveredFiles: rootFiles });
  const sany = !config.checkSany || opts.skipSany
    ? { ok: true, skipped: true, errors: [], output: "" }
    : runSanySyntaxCheck(rootDir, config, { specPath: cfgValidation.specPath, toolchainRootDir: opts.toolchainRootDir });
  const gitState = opts.skipGit
    ? { committedDiff: "", workingDiff: "", staleSyncCommits: [], gitError: null }
    : readGitDriftState(rootDir, syncCommit, effectiveCoveredFiles);
  const coveredHashMismatch = coveredHashMatched
    ? null
    : `Covered files SHA-256 mismatch: expected="${String(syncCoveredSha256).slice(0, 12)}" vs actual="${actualCoveredSha256.slice(0, 12)}"`;
  const staleSyncMismatch = gitState.staleSyncCommits.length === 0
    ? null
    : `SYNC_COMMIT ${syncCommit} is stale: ${gitState.staleSyncCommits.length} commit(s) modified covered source files since SYNC_COMMIT (${gitState.staleSyncCommits.join("; ")}) — audit diffs, run full TLC, and advance SYNC_COMMIT`;
  const ok = Boolean(
    coveredHashMatched && gitState.staleSyncCommits.length === 0 && !gitState.gitError &&
      sidecarMismatches.length === 0 && tier2Report.ok && constantMismatches.length === 0 &&
      cfgValidation.ok && skillMismatches.length === 0 && sany.ok,
  );
  return {
    ok, hasDrift: !ok, syncCommit, syncCoveredSha256, actualCoveredSha256,
    coveredHashMatched, coveredHashMismatch, staleSyncMismatch, effectiveCoveredFiles, sidecarMismatches,
    tier2CheckedFiles: tier2Report.checkedFiles, tier2Failures: tier2Report.failures,
    constantMismatches, cfgMismatches: cfgValidation.errors, cfgValidation, skillMismatches, sany, ...gitState,
  };
}

export function collectDriftErrors(drift) {
  const errs = [];
  if (drift.coveredHashMismatch) errs.push(drift.coveredHashMismatch);
  if (drift.staleSyncMismatch) errs.push(drift.staleSyncMismatch);
  if (drift.gitError) errs.push(`git ancestry/diff check failed: ${drift.gitError}`);
  errs.push(...drift.sidecarMismatches, ...drift.tier2Failures, ...(drift.constantMismatches ?? []), ...drift.skillMismatches, ...drift.cfgValidation.errors, ...drift.sany.errors);
  return errs;
}

export function printDriftReport(config, opts = {}) {
  const report = evaluateFormalDrift(config, opts);
  console.log(`\n=== ${config.moduleName} Dual-Tier Drift & Syntax Check (SYNC_COMMIT=${report.syncCommit}, tier1Sha256=${report.actualCoveredSha256.slice(0, 12)}, ${report.effectiveCoveredFiles.length} Tier-1 files, ${report.tier2CheckedFiles.length} Tier-2 shells) ===`);
  if (report.coveredHashMismatch) console.error(`[DRIFT] ${report.coveredHashMismatch}`);
  if (report.staleSyncMismatch) console.error(`[DRIFT] ${report.staleSyncMismatch}`);
  if (report.committedDiff) console.error(`[DRIFT] Committed changes in Tier-1 covered files since SYNC_COMMIT:\n${report.committedDiff}`);
  if (report.workingDiff) console.error(`[DRIFT] Uncommitted working-tree changes in Tier-1 covered files:\n${report.workingDiff}`);
  for (const e of report.sidecarMismatches) console.error(`[SIDECAR] ${e}`);
  for (const e of report.tier2Failures) console.error(`[TIER2] ${e}`);
  for (const e of report.constantMismatches) console.error(`[PARITY] ${e}`);
  for (const e of report.skillMismatches) console.error(`[PARITY] ${e}`);
  for (const e of report.cfgValidation.errors) console.error(`[CONFIG] ${e}`);
  for (const e of report.sany.errors) console.error(`[SANY] ${e}`);
  if (!report.sany.ok && report.sany.output) console.error(report.sany.output);
  if (report.gitError) console.error(`[DRIFT] Unable to verify SYNC_COMMIT ancestry / git diff (${report.gitError}) — failing closed`);
  if (report.ok) console.log("Clean: zero drift in Tier-1 covered files (non-transitive SHA-256 + fail-closed sidecar/barrel guard), all Tier-2 shell invariants passed, and full model/config/SKILL parity.");
  return report;
}

function makeCheckResult(overrides) {
  return { ok: false, cfgOnly: false, driftOnly: false, drift: null, validation: null, mainPassed: false, main: null, mutants: [], errors: [], ...overrides };
}

function evaluateMainModel(config, toolchain, validation, opts, log, logErr, errors) {
  const commonRun = { javaBin: toolchain.javaBin, tlaJar: toolchain.tlaJar, specPath: validation.specPath, specFilename: config.specFilename, timeoutMs: config.tlcTimeoutMs ?? 120_000, maxBuffer: config.tlcMaxBuffer ?? 16 * 1024 * 1024 };
  log(`\n=== Main Model (${config.mainCfgFilename}) ===`);
  if (config.perInvariantMain) {
    const expectedViolations = config.expectedMainViolations ?? new Set();
    const tmpCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-tlc-cfg-${config.slug}-`));
    let allPassed = true;
    try {
      for (const inv of validation.mainInvariants) {
        const singleCfg = path.join(tmpCfgDir, `main-${inv}.cfg`);
        makeSingleInvariantCfg(validation.mainCfgPath, inv, singleCfg);
        const run = runTlcIsolated({ ...commonRun, cfgPath: singleCfg, label: `${config.slug}-main-${inv}` });
        const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk } = run.parsed;
        const statsStr = formatTlcStats(run);
        if (syntaxOrSemanticErr) {
          logErr(`  [FAIL] ${inv}: TLA+ syntax/semantic error\n${run.output}`);
          errors.push(`Main model invariant ${inv} failed: TLA+ syntax/semantic error`);
          allPassed = false;
          break;
        }
        if (deadlock) {
          logErr(`  [FAIL] ${inv}: Deadlock reached [${statsStr}]`);
          if (opts.showTrace) logErr(run.output);
          errors.push(`Main model invariant ${inv} failed: Deadlock reached`);
          allPassed = false;
        } else if (violatedInvs.includes(inv)) {
          if (expectedViolations.has(inv)) log(`  [KNOWN FINDING] ${inv}: violated (documented baseline) [${statsStr}]`);
          else { logErr(`  [FAIL] ${inv}: violated (UNEXPECTED) [${statsStr}]`); errors.push(`Main model invariant ${inv} failed: violated`); allPassed = false; }
          if (opts.showTrace) logErr(run.output);
        } else if (modelCompletedOk) {
          log(`  [PASS${expectedViolations.has(inv) ? " - RESOLVED!" : ""}] ${inv} [${statsStr}]`);
        } else {
          logErr(`  [FAIL] ${inv}: unexpected TLC termination [${statsStr}]\n${run.output}`);
          errors.push(`Main model invariant ${inv} failed: unexpected TLC termination`);
          allPassed = false;
        }
      }
    } finally {
      fs.rmSync(tmpCfgDir, { recursive: true, force: true });
    }
    return { mainPassed: allPassed, mainResult: { passed: allPassed } };
  }

  const run = runTlcIsolated({ ...commonRun, cfgPath: validation.mainCfgPath, label: `${config.slug}-main` });
  const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
  const statsStr = formatTlcStats(run);
  const mainPassed = Boolean(modelCompletedOk && !deadlock && !syntaxOrSemanticErr && violatedInvs.length === 0);
  const mainResult = { passed: mainPassed, violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed, output: run.output };
  if (mainPassed) {
    log(`  [PASS] All ${validation.mainInvariants.length} invariants hold, 0 deadlocks [${statsStr}]`);
  } else {
    const reason = syntaxOrSemanticErr ? "TLA+ syntax/semantic error" : deadlock ? "Deadlock reached" : violatedInvs.length > 0 ? `violated ${violatedInvs.join(", ")}` : `unexpected TLC termination (exit=${run.status})`;
    logErr(`  [FAIL] ${config.mainCfgFilename}: ${reason} [${statsStr}]`);
    if (opts.showTrace || syntaxOrSemanticErr) logErr(run.output);
    errors.push(`Main model failed: ${reason}`);
  }
  return { mainPassed, mainResult };
}

function evaluateMutants(config, toolchain, validation, opts, log, logErr, errors) {
  const commonRun = { javaBin: toolchain.javaBin, tlaJar: toolchain.tlaJar, specPath: validation.specPath, specFilename: config.specFilename, timeoutMs: config.tlcTimeoutMs ?? 120_000, maxBuffer: config.tlcMaxBuffer ?? 16 * 1024 * 1024 };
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
      ...commonRun, cfgPath: path.join(validation.mutantsDir, file), label: `${config.slug}-mutant-${name}`,
      mutantTlaPath: fs.existsSync(mutantTlaPath) ? mutantTlaPath : null,
    });
    const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
    const statsStr = states ? `${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}` : `exit=${run.status}`;
    const rejectDeadlock = config.rejectMutantDeadlock ?? config.checkMutantTla !== false;
    const caught = !syntaxOrSemanticErr && (!rejectDeadlock || !deadlock) && violatedInvs.length > 0 && (expected.length === 0 || violatedInvs.some((v) => expected.includes(v)));
    mutantResults.push({ name, passed: caught, violatedInvs, expected, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed, output: run.output });
    if (caught) log(`  [PASS] ${name}: caught (${violatedInvs.join(", ")}) [${statsStr}]`);
    else {
      const reason = syntaxOrSemanticErr ? "TLA+ syntax/semantic error" : deadlock ? "Deadlock reached instead of expected invariant" : violatedInvs.length > 0 ? `violated ${violatedInvs.join(", ")} (expected ${expected.join("|")})` : modelCompletedOk ? "NOT CAUGHT (model passed!)" : `unexpected TLC termination (exit=${run.status})`;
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
  const onlyMutant = opts.onlyMutant ?? null;
  const log = (...m) => { if (!silent) console.log(...m); };
  const logErr = (...m) => { if (!silent) console.error(...m); };

  if (opts.driftOnly) {
    const drift = silent ? evaluateFormalDrift(config, { rootDir }) : printDriftReport(config, { rootDir });
    if (!drift.ok) logErr(`\n[FAIL] Formal ${config.slug} drift/syntax check failed. Update ${config.modelRelDir}/${config.specFilename} if needed, run \`npm run formal:${config.slug} -- --allow-drift\`, and sync SYNC_COMMIT & SYNC_COVERED_SHA256 in both scripts/formal/${config.scriptName} and ${config.skillRel}.`);
    return makeCheckResult({ ok: drift.ok, driftOnly: true, drift, validation: drift.cfgValidation, errors: collectDriftErrors(drift) });
  }
  const validation = validateFormalConfigs(rootDir, config);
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
    const hint = config.bootstrapHint ?? `Run \`node scripts/formal/${config.scriptName} --bootstrap-only\` first.`;
    const errMsg = !toolchain.javaBin ? `Java >= 11 not found. ${hint}` : !toolchain.tlaJar ? `Missing ${path.join(rootDir, ".tools/formal/tla2tools.jar")}. ${hint}` : `tla2tools.jar SHA-256 mismatch (expected ${expectedSha256}, actual ${toolchain.jarSha256}).`;
    logErr(`[toolchain] ${errMsg}`);
    return makeCheckResult({ validation, errors: [errMsg] });
  }
  log(`[toolchain] Java: ${toolchain.javaSource}\n[toolchain] TLC:  ${DEFAULT_TLA_RELEASE_TAG} (sha256:${toolchain.jarSha256.slice(0, 12)}...)`);
  const drift = silent ? evaluateFormalDrift(config, { rootDir }) : printDriftReport(config, { rootDir });
  const errors = [];
  if (config.checkSany && !drift.sany.ok) return makeCheckResult({ drift, validation, errors: [...drift.sany.errors] });
  if (!drift.ok) {
    if (opts.allowDrift) logErr("[WARN] --allow-drift active; proceeding with TLC for iterative modeling ONLY (NOT valid for gate pass).");
    else { logErr(`[FAIL] Covered source/model drift detected — refusing to exit 0 until ${config.specFilename}, SYNC_COMMIT & SYNC_COVERED_SHA256 are reconciled (pass --allow-drift only while editing the model).`); errors.push(...collectDriftErrors(drift)); }
  }
  const { mainPassed, mainResult } = onlyMutant ? { mainPassed: true, mainResult: null } : evaluateMainModel(config, toolchain, validation, opts, log, logErr, errors);
  const mutantResults = opts.mainOnly ? [] : evaluateMutants(config, toolchain, validation, { ...opts, rootDir, onlyMutant }, log, logErr, errors);
  const modelOk = (onlyMutant ? true : mainPassed) && mutantResults.every((m) => m.passed);
  if (modelOk && !onlyMutant && !opts.mainOnly) log(`\n[formal] TLC verified covered files SHA-256: ${drift.actualCoveredSha256}`);
  return makeCheckResult({ ok: errors.length === 0 && modelOk, drift, validation, mainPassed, main: mainResult, mutants: mutantResults, errors });
}

export function parseFormalCliArgs(argv, { allowBootstrap = true, allowCfgOnly = true } = {}) {
  const options = {
    "drift-only": { type: "boolean", default: false },
    "allow-drift": { type: "boolean", default: false },
    "main-only": { type: "boolean", default: false },
    trace: { type: "boolean", default: false },
    mutant: { type: "string" },
  };
  if (allowBootstrap) options["bootstrap-only"] = { type: "boolean", default: false };
  if (allowCfgOnly) options["cfg-only"] = { type: "boolean", default: false };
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
  const cli = parseFormalCliArgs(argv, { allowBootstrap: config.allowBootstrap !== false, allowCfgOnly: config.allowCfgOnly !== false });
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

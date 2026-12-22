#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { builtinModules, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { compactJsWhitespace, lexJsTs } from "./audit/js-lexer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "dist/cloud/wxtz-api");
const REL_IMPORT_RE = /(?:(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?|import\s*\(\s*)["'`](\.\.?\/[^"'`${}\\]+)["'`]/g;
const DYNAMIC_IMPORT_FIRST_ARG_RE = /(?:^|[^.\w$])import\s*\(\s*([^,)]*)/g;
const STATIC_LITERAL_RE = /^(["'`])([^"'`${}\\]+)\1$/;
const ESCAPED_STATIC_SPECIFIER_RE = /(?:\bfrom\s*|(?:^|[\n;])\s*import\s*)(?:"[^"\n]*\\[^"\n]*"|'[^'\n]*\\[^'\n]*')/;

function stripSpecifierQueryHash(spec) {
  return spec.replace(/[?#][\s\S]*$/, "");
}

function hasUnresolvableImportSpecifier(codeNoComments) {
  if (ESCAPED_STATIC_SPECIFIER_RE.test(codeNoComments)) return true;
  for (const m of codeNoComments.matchAll(DYNAMIC_IMPORT_FIRST_ARG_RE)) {
    const arg = m[1].trim();
    if (!STATIC_LITERAL_RE.test(arg)) return true;
  }
  return false;
}

function walkSourceTs(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "__tests__" || ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkSourceTs(full, out);
    else if (ent.isFile() && ent.name.endsWith(".ts") && !ent.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function rewriteImports(jsCode, depthFromOutRoot) {
  const sharedPrefix = depthFromOutRoot === 0 ? "./shared/index.mjs" : `${"../".repeat(depthFromOutRoot)}shared/index.mjs`;
  return jsCode
    .replace(/^[ \t]+$/gm, "")
    .replace(/(from\s+["'])@wxtz\/shared(["'])/g, `$1${sharedPrefix}$2`)
    .replace(/(import\s*\(\s*["'])@wxtz\/shared(["']\s*\))/g, `$1${sharedPrefix}$2`)
    .replace(/(from\s+["'](?:\.\.?\/[^"']+))\.ts(["'])/g, "$1.mjs$2")
    .replace(/(^\s*import\s+["'](?:\.\.?\/[^"']+))\.ts(["'])/gm, "$1.mjs$2")
    .replace(/(import\s*\(\s*["'](?:\.\.?\/[^"']+))\.ts(["']\s*\))/g, "$1.mjs$2");
}

function compileTree(srcDir, outDir, outSubdir) {
  for (const absTs of walkSourceTs(srcDir)) {
    const dest = path.join(outDir, outSubdir, path.relative(srcDir, absTs).replace(/\.ts$/, ".mjs"));
    const relFromOutRoot = path.relative(outDir, path.dirname(dest));
    const depth = relFromOutRoot === "" ? 0 : relFromOutRoot.split(path.sep).length;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, compactJsWhitespace(rewriteImports(stripTypeScriptTypes(fs.readFileSync(absTs, "utf8"), { mode: "strip" }), depth)), "utf8");
  }
}

function walkMjsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkMjsFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith(".mjs")) out.push(full);
  }
  return out;
}

function collectReachableMjs(outDir, entryFile) {
  const reachable = new Set();
  const queue = [path.resolve(entryFile)];
  while (queue.length > 0) {
    const cur = queue.pop();
    if (reachable.has(cur) || !fs.existsSync(cur)) continue;
    reachable.add(cur);
    const { codeNoComments } = lexJsTs(fs.readFileSync(cur, "utf8"));
    for (const m of codeNoComments.matchAll(REL_IMPORT_RE)) {
      const target = path.resolve(path.dirname(cur), stripSpecifierQueryHash(m[1]));
      if (fs.existsSync(target) && fs.statSync(target).isFile() && !reachable.has(target)) {
        queue.push(target);
      }
    }
  }
  return reachable;
}

function collectExportedSymbols(filePath, cache = new Map(), visiting = new Set()) {
  const abs = path.resolve(filePath);
  if (cache.has(abs)) return cache.get(abs);
  if (visiting.has(abs) || !fs.existsSync(abs)) return new Set();
  visiting.add(abs);
  const { codeNoComments } = lexJsTs(fs.readFileSync(abs, "utf8"));
  const names = new Set();
  for (const m of codeNoComments.matchAll(/\bexport\s+(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    names.add(m[1]);
  }
  for (const m of codeNoComments.matchAll(/\bexport\s*\{([^}]*)\}(?:\s*from\s*["']([^"']+)["'])?/g)) {
    for (const part of m[1].split(",")) {
      const p = part.trim();
      if (!p) continue;
      const asParts = p.split(/\s+as\s+/);
      names.add((asParts[1] ?? asParts[0]).trim());
    }
  }
  for (const m of codeNoComments.matchAll(/\bexport\s*\*\s*from\s*["'](\.\.?\/[^"']+)["']/g)) {
    const target = path.resolve(path.dirname(abs), m[1]);
    for (const sym of collectExportedSymbols(target, cache, visiting)) names.add(sym);
  }
  visiting.delete(abs);
  cache.set(abs, names);
  return names;
}

function parseNamedImportBindings(clause) {
  const trimmed = clause.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  const inner = trimmed.slice(1, -1);
  if (inner.includes("{") || inner.includes("}")) return null;
  const names = [];
  for (const part of inner.split(",")) {
    const p = part.trim();
    if (!p) continue;
    const m = /^([A-Za-z_$][\w$]*)(?:\s+as\s+[A-Za-z_$][\w$]*)?$/.exec(p);
    if (!m) return null;
    names.push(m[1]);
  }
  return names;
}

export function collectBarrelNamedImports(outDir, reachableFiles) {
  const sharedIndexAbs = path.resolve(outDir, "shared/index.mjs");
  const cloudContractsAbs = path.resolve(outDir, "shared/contracts/cloudContracts.mjs");
  const barrelTargets = new Set([sharedIndexAbs, cloudContractsAbs]);
  const imported = new Set();

  for (const file of reachableFiles) {
    const absFile = path.resolve(file);
    const { codeNoComments } = lexJsTs(fs.readFileSync(absFile, "utf8"));
    if (hasUnresolvableImportSpecifier(codeNoComments)) return null;

    for (const m of codeNoComments.matchAll(DYNAMIC_IMPORT_FIRST_ARG_RE)) {
      const arg = m[1].trim();
      const lit = STATIC_LITERAL_RE.exec(arg);
      if (!lit) return null;
      const cleanSpec = stripSpecifierQueryHash(lit[2]);
      if (cleanSpec.startsWith(".") && barrelTargets.has(path.resolve(path.dirname(absFile), cleanSpec))) return null;
    }
    for (const m of codeNoComments.matchAll(/(?:^|[\n;])\s*import\s+["'](\.\.?\/[^"']+)["']/g)) {
      const cleanSpec = stripSpecifierQueryHash(m[1]);
      if (barrelTargets.has(path.resolve(path.dirname(absFile), cleanSpec))) return null;
    }

    const fromRe = /\bfrom\s*["'](\.\.?\/[^"']+)["']/g;
    let m;
    while ((m = fromRe.exec(codeNoComments)) !== null) {
      const rawSpec = m[1];
      const cleanSpec = stripSpecifierQueryHash(rawSpec);
      const targetAbs = path.resolve(path.dirname(absFile), cleanSpec);
      if (!barrelTargets.has(targetAbs)) continue;
      if (cleanSpec !== rawSpec) return null;

      const prefix = codeNoComments.slice(0, m.index);
      let lastKw = null;
      let lastClauseStart = -1;
      for (const sm of prefix.matchAll(/(?:^|[\n;])\s*(import|export)\b/g)) {
        lastKw = sm[1];
        lastClauseStart = (sm.index ?? 0) + sm[0].length;
      }
      if (!lastKw || lastClauseStart < 0) return null;
      const clause = prefix.slice(lastClauseStart).trim();
      if (lastKw === "export" && clause === "*" && absFile === sharedIndexAbs && targetAbs === cloudContractsAbs) {
        continue;
      }
      const names = parseNamedImportBindings(clause);
      if (!names) return null;
      for (const name of names) imported.add(name);
    }
  }
  return imported;
}

function pruneBarrelStarExports(barrelPath, neededSymbols, exportCache) {
  if (!fs.existsSync(barrelPath)) return;
  const src = fs.readFileSync(barrelPath, "utf8");
  const lines = src.split("\n");
  const kept = [];
  for (const line of lines) {
    const m = line.match(/^\s*export\s*\*\s*from\s*["'](\.\.?\/[^"']+)["']\s*;?\s*$/);
    if (!m) {
      kept.push(line);
      continue;
    }
    const target = path.resolve(path.dirname(barrelPath), m[1]);
    const syms = collectExportedSymbols(target, exportCache);
    let used = false;
    for (const s of syms) {
      if (neededSymbols.has(s)) {
        used = true;
        break;
      }
    }
    if (used) kept.push(line);
  }
  const next = kept.join("\n");
  if (next !== src) fs.writeFileSync(barrelPath, next, "utf8");
}

function removeEmptyDirs(dir, rootDir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const sub = path.join(dir, ent.name);
    removeEmptyDirs(sub, rootDir);
    if (sub !== rootDir && fs.readdirSync(sub).length === 0) fs.rmdirSync(sub);
  }
}

export function pruneUnreachableCloudModules(outDir, entryFile) {
  const initialReachable = collectReachableMjs(outDir, entryFile);
  for (const file of initialReachable) {
    const { codeNoComments } = lexJsTs(fs.readFileSync(file, "utf8"));
    if (hasUnresolvableImportSpecifier(codeNoComments)) return [];
  }
  const sharedNamed = collectBarrelNamedImports(outDir, initialReachable);
  if (sharedNamed !== null) {
    const exportCache = new Map();
    pruneBarrelStarExports(path.join(outDir, "shared/index.mjs"), sharedNamed, exportCache);
    pruneBarrelStarExports(path.join(outDir, "shared/contracts/cloudContracts.mjs"), sharedNamed, exportCache);
  }
  const finalReachable = collectReachableMjs(outDir, entryFile);
  const prunedFiles = [];
  for (const file of walkMjsFiles(outDir)) {
    if (!finalReachable.has(path.resolve(file))) {
      fs.rmSync(file, { force: true });
      prunedFiles.push(path.relative(outDir, file).replace(/\\/g, "/"));
    }
  }
  removeEmptyDirs(outDir, outDir);
  return prunedFiles.sort();
}

function computeDirBreakdown(outDir) {
  const byDir = new Map();
  let totalBytes = 0;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const bytes = fs.statSync(full).size;
        totalBytes += bytes;
        const relDir = path.relative(outDir, path.dirname(full)).replace(/\\/g, "/") || ".";
        byDir.set(relDir, (byDir.get(relDir) ?? 0) + bytes);
      }
    }
  };
  walk(outDir);
  const dirBreakdown = [...byDir.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([dir, bytes]) => ({ dir, bytes, kb: Number((bytes / 1024).toFixed(2)) }));
  return { totalBytes, dirBreakdown };
}

const NODE_BUILTINS = new Set(builtinModules.flatMap((m) => (m.startsWith("node:") ? [m, m.slice(5)] : [m, `node:${m}`])));

function readExternalRuntimeDeps(pkgPaths) {
  const deps = { "@cloudbase/node-sdk": "^4.2.1", "wx-server-sdk": "~2.6.3" };
  for (const rel of pkgPaths) {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
    for (const [name, ver] of Object.entries(pkg.dependencies ?? {})) {
      if (name.startsWith("@wxtz/")) continue;
      deps[name] = String(ver);
    }
  }
  return deps;
}

function packageNameFromSpecifier(spec) {
  if (spec.startsWith("@")) {
    const parts = spec.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
  }
  return spec.split("/")[0] ?? spec;
}

function assertNoUndeclaredBareImports(outDir, declaredDeps) {
  const missing = [];
  const walkMjs = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkMjs(full);
      else if (ent.isFile() && ent.name.endsWith(".mjs")) {
        const src = fs.readFileSync(full, "utf8");
        for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
          const spec = m[1] ?? m[2] ?? "";
          if (!spec || spec.startsWith(".") || spec.startsWith("/") || NODE_BUILTINS.has(spec)) continue;
          const pkgName = packageNameFromSpecifier(spec);
          if (!Object.prototype.hasOwnProperty.call(declaredDeps, pkgName)) {
            missing.push(`${path.relative(outDir, full)} -> ${spec}`);
          }
        }
      }
    }
  };
  walkMjs(outDir);
  if (missing.length > 0) {
    throw new Error(`Cloud bundle imports undeclared bare package(s) missing from dist/cloud/wxtz-api/package.json:\n${missing.join("\n")}`);
  }
}

export function buildCloudArtifact(opts = {}) {
  const outDir = opts.outDir ? path.resolve(opts.outDir) : OUT_DIR;
  const maxColdStartMs = Number(opts.maxColdStartMs ?? 150);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  compileTree(path.join(ROOT, "packages/shared/src"), outDir, "shared");
  compileTree(path.join(ROOT, "packages/cloud/src"), outDir, "cloud");

  const entryFile = path.join(outDir, "entry.mjs");
  fs.writeFileSync(entryFile, `export { doctor, main } from "./cloud/cloudEntry.mjs";\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "index.js"), `"use strict";
let entryPromise = null;
function loadEntry() {
  if (!entryPromise) entryPromise = import("./entry.mjs").catch((err) => { entryPromise = null; throw err; });
  return entryPromise;
}
exports.doctor = async function doctor() { return (await loadEntry()).doctor(); };
exports.main = async function main(event, context) { return (await loadEntry()).main(event, context); };
`, "utf8");

  const prunedFiles = pruneUnreachableCloudModules(outDir, entryFile);

  const declaredDeps = readExternalRuntimeDeps(["packages/shared/package.json", "packages/cloud/package.json"]);
  assertNoUndeclaredBareImports(outDir, declaredDeps);

  fs.writeFileSync(path.join(outDir, "package.json"), JSON.stringify({
    name: "wxtz-api", version: "0.1.0", private: true, main: "index.js", engines: { node: ">=18.0.0" },
    dependencies: declaredDeps,
  }, null, 2) + "\n", "utf8");

  const { totalBytes, dirBreakdown } = computeDirBreakdown(outDir);
  const maxBytes = Math.floor(1.5 * 1024 * 1024);
  if (totalBytes > maxBytes) throw new Error(`Cloud bundle size ${totalBytes} bytes exceeds 1.5 MB limit (${maxBytes} bytes)`);
  const headroomBytes = maxBytes - totalBytes;

  const probeEnv = { ...process.env, NODE_ENV: process.env.NODE_ENV === "production" ? "test" : (process.env.NODE_ENV ?? "test") };
  const coldProbe = execFileSync(process.execPath, [
    "-e",
    `const t0=performance.now();const fn=require(${JSON.stringify(path.join(outDir, "index.js"))});fn.main({action:"__doctor"}).then((r)=>{const coldMs=Number((performance.now()-t0).toFixed(2));if(!r.ok||!r.data.ok)process.exit(1);console.log(JSON.stringify({ok:true,coldMs,data:r.data}));}).catch((e)=>{console.error(e);process.exit(1);});`,
  ], { encoding: "utf8", env: probeEnv });
  const probeResult = JSON.parse(coldProbe.trim());
  if (probeResult.coldMs > maxColdStartMs) throw new Error(`Cloud bundle cold start ${probeResult.coldMs}ms exceeds ${maxColdStartMs}ms budget`);

  return {
    ok: true, outDir, totalBytes, totalKb: Number((totalBytes / 1024).toFixed(2)),
    maxBytes, headroomBytes, headroomKb: Number((headroomBytes / 1024).toFixed(2)),
    coldStartMs: probeResult.coldMs, collections: probeResult.data.collections,
    prunedFiles, dirBreakdown,
  };
}

if (Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  console.log(JSON.stringify(buildCloudArtifact(), null, 2));
}

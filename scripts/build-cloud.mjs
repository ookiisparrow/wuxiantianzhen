#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { builtinModules, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { compactJsWhitespace } from "./audit/js-lexer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "dist/cloud/wxtz-api");

function walkSourceTs(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "__tests__" || ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkSourceTs(full, out);
    else if (ent.isFile() && ent.name.endsWith(".ts")) out.push(full);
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

function compileTree(srcDir, outSubdir) {
  for (const absTs of walkSourceTs(srcDir)) {
    const dest = path.join(OUT_DIR, outSubdir, path.relative(srcDir, absTs).replace(/\.ts$/, ".mjs"));
    const relFromOutRoot = path.relative(OUT_DIR, path.dirname(dest));
    const depth = relFromOutRoot === "" ? 0 : relFromOutRoot.split(path.sep).length;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, compactJsWhitespace(rewriteImports(stripTypeScriptTypes(fs.readFileSync(absTs, "utf8"), { mode: "strip" }), depth)), "utf8");
  }
}

function computeDirBytes(dir) {
  let total = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    total += ent.isDirectory() ? computeDirBytes(full) : ent.isFile() ? fs.statSync(full).size : 0;
  }
  return total;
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

export function buildCloudArtifact() {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  compileTree(path.join(ROOT, "packages/shared/src"), "shared");
  compileTree(path.join(ROOT, "packages/cloud/src"), "cloud");

  fs.writeFileSync(path.join(OUT_DIR, "entry.mjs"), `export { doctor, main } from "./cloud/cloudEntry.mjs";\n`, "utf8");
  fs.writeFileSync(path.join(OUT_DIR, "index.js"), `"use strict";
let entryPromise = null;
function loadEntry() {
  if (!entryPromise) entryPromise = import("./entry.mjs").catch((err) => { entryPromise = null; throw err; });
  return entryPromise;
}
exports.doctor = async function doctor() { return (await loadEntry()).doctor(); };
exports.main = async function main(event, context) { return (await loadEntry()).main(event, context); };
`, "utf8");

  const declaredDeps = readExternalRuntimeDeps(["packages/shared/package.json", "packages/cloud/package.json"]);
  assertNoUndeclaredBareImports(OUT_DIR, declaredDeps);

  fs.writeFileSync(path.join(OUT_DIR, "package.json"), JSON.stringify({
    name: "wxtz-api", version: "0.1.0", private: true, main: "index.js", engines: { node: ">=18.0.0" },
    dependencies: declaredDeps,
  }, null, 2) + "\n", "utf8");

  const totalBytes = computeDirBytes(OUT_DIR), maxBytes = Math.floor(1.5 * 1024 * 1024);
  if (totalBytes > maxBytes) throw new Error(`Cloud bundle size ${totalBytes} bytes exceeds 1.5 MB limit (${maxBytes} bytes)`);

  const probeEnv = { ...process.env, NODE_ENV: process.env.NODE_ENV === "production" ? "test" : (process.env.NODE_ENV ?? "test") };
  const coldProbe = execFileSync(process.execPath, [
    "-e",
    `const t0=performance.now();const fn=require(${JSON.stringify(path.join(OUT_DIR, "index.js"))});fn.main({action:"__doctor"}).then((r)=>{const coldMs=Number((performance.now()-t0).toFixed(2));if(!r.ok||!r.data.ok)process.exit(1);console.log(JSON.stringify({ok:true,coldMs,data:r.data}));}).catch((e)=>{console.error(e);process.exit(1);});`,
  ], { encoding: "utf8", env: probeEnv });
  const probeResult = JSON.parse(coldProbe.trim());
  if (probeResult.coldMs > 150) throw new Error(`Cloud bundle cold start ${probeResult.coldMs}ms exceeds 150ms budget`);

  return {
    ok: true, outDir: OUT_DIR, totalBytes, totalKb: Number((totalBytes / 1024).toFixed(2)),
    coldStartMs: probeResult.coldMs, collections: probeResult.data.collections,
  };
}

if (Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  console.log(JSON.stringify(buildCloudArtifact(), null, 2));
}

#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import { scanJsTsModuleSpecifiers } from "./audit/js-lexer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "dist/cloud/wxtz-api");
const NODE_BUILTINS = new Set(builtinModules.flatMap((m) => (m.startsWith("node:") ? [m, m.slice(5)] : [m, `node:${m}`])));

export const CLOUD_BUNDLE_BLACKLIST_PATTERNS = Object.freeze([
  /packages\/cloud\/src\/kit\/inMemoryDb\.ts$/,
  /packages\/cloud\/src\/kit\/worldInvariants\.ts$/,
  /packages\/cloud\/src\/ports\/mockPorts\.ts$/,
  /packages\/shared\/src\/doudian\/csvParsers\.ts$/,
  /packages\/shared\/src\/doudian\/endpoints\.ts$/,
  /packages\/shared\/src\/worktreePorts\.ts$/,
  /packages\/workstation\//,
]);

const UNREACHABLE_PARSE_BLACKLIST = Object.freeze([
  /packages\/cloud\/src\/kit\/inMemoryDb\.ts$/,
  /packages\/cloud\/src\/kit\/worldInvariants\.ts$/,
  /packages\/cloud\/src\/ports\/mockPorts\.ts$/,
  /packages\/workstation\//,
]);

export const CLOUD_ARTIFACT_BLACKLIST_FILENAMES = Object.freeze([
  /inMemoryDb/i,
  /worldInvariants/i,
  /mockPorts/i,
  /csvParsers/i,
  /worktreePorts/i,
  /workstation/i,
]);

export const EXPECTED_ROUTE_CHUNK_NAMES = Object.freeze([
  "auth",
  "weaver",
  "reviewer",
  "buyer",
  "admin",
  "adminDispatch",
  "system",
]);

export const CLOUD_BUNDLE_HARD_CAP_BYTES = 990 * 1024;

function isSafeSubpathSegments(rel) {
  return Boolean(rel) && !rel.includes("\\") && !rel.includes("*") && !rel.split("/").some((seg) => !seg || seg === "." || seg === "..");
}

function loadSharedSubpathAbsMap(sharedPkgPath = path.join(ROOT, "packages/shared/package.json")) {
  const pkg = JSON.parse(fs.readFileSync(sharedPkgPath, "utf8"));
  const sharedRoot = path.dirname(sharedPkgPath);
  const map = new Map();
  for (const [key, rawTarget] of Object.entries(pkg.exports ?? {})) {
    if (typeof rawTarget !== "string" || !rawTarget.startsWith("./src/") || !rawTarget.endsWith(".ts") || rawTarget.endsWith(".d.ts")) continue;
    const relTs = rawTarget.slice("./src/".length);
    if (!isSafeSubpathSegments(relTs)) continue;
    const subKey = key === "." ? "" : key.startsWith("./") ? key.slice(2) : null;
    if (subKey === null || (subKey !== "" && !isSafeSubpathSegments(subKey))) continue;
    map.set(subKey === "" ? "@wxtz/shared" : `@wxtz/shared/${subKey}`, path.resolve(sharedRoot, rawTarget));
  }
  return map;
}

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

function assertNoUncheckedSourceRequires(emittedAbsFiles, declaredDeps) {
  const violations = [];
  for (const absFile of emittedAbsFiles) {
    if (!fs.existsSync(absFile)) continue;
    const src = fs.readFileSync(absFile, "utf8");
    const rel = path.relative(ROOT, absFile).replace(/\\/g, "/");
    if (/\bcreateRequire\b/.test(src)) {
      violations.push(`${rel}: forbidden createRequire usage in cloud bundle`);
    }
    const { specifiers, hasLexAnomaly } = scanJsTsModuleSpecifiers(src, { includeRequire: true, includeTypeOnly: false });
    if (hasLexAnomaly) {
      violations.push(`${rel}: unparseable source module during require scan (fail-closed)`);
      continue;
    }
    for (const s of specifiers) {
      if (s.kind !== "require") continue;
      const spec = s.cleanSpec;
      if (!spec || spec.startsWith(".") || spec.startsWith("/") || NODE_BUILTINS.has(spec)) continue;
      const pkgName = packageNameFromSpecifier(spec);
      if (!Object.prototype.hasOwnProperty.call(declaredDeps, pkgName)) {
        violations.push(`${rel}: require("${spec}") references undeclared bare package`);
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(`Cloud bundle source contains forbidden dynamic/require dependency:\n${violations.sort().join("\n")}`);
  }
}

export function assertNoBlacklistedBundleInputs(metafile, rootDir = ROOT) {
  const parsedHits = [];
  for (const inputPath of Object.keys(metafile?.inputs ?? {})) {
    const rel = path.relative(rootDir, path.resolve(rootDir, inputPath)).replace(/\\/g, "/");
    if (UNREACHABLE_PARSE_BLACKLIST.some((re) => re.test(rel))) {
      parsedHits.push(rel);
    }
  }
  const emittedInputs = new Set();
  for (const output of Object.values(metafile?.outputs ?? {})) {
    for (const [inputPath, info] of Object.entries(output.inputs ?? {})) {
      if (info && info.bytesInOutput > 0) {
        emittedInputs.add(path.relative(rootDir, path.resolve(rootDir, inputPath)).replace(/\\/g, "/"));
      }
    }
  }
  const hits = [...emittedInputs].filter((rel) => CLOUD_BUNDLE_BLACKLIST_PATTERNS.some((re) => re.test(rel)));
  const bundledDeps = [...emittedInputs].filter(
    (rel) => rel === "node_modules" || rel.startsWith("node_modules/") || rel.includes("/node_modules/"),
  );
  if (parsedHits.length > 0 || hits.length > 0) {
    const all = [...new Set([...parsedHits, ...hits])].sort();
    throw new Error(`Cloud bundle included blacklisted non-production module(s):\n${all.join("\n")}`);
  }
  if (bundledDeps.length > 0) {
    throw new Error(`Cloud bundle bundled undeclared node_modules package(s) missing from dist/cloud/wxtz-api/package.json:\n${bundledDeps.sort().join("\n")}`);
  }
}

export function assertNoUndeclaredBareImports(outDir, declaredDeps) {
  const missing = [];
  const parseErrors = [];
  const walkMjs = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkMjs(full);
      else if (ent.isFile() && ent.name.endsWith(".mjs")) {
        const rel = path.relative(outDir, full).replace(/\\/g, "/");
        const { specifiers, unresolvableDynamicCount, hasLexAnomaly } = scanJsTsModuleSpecifiers(
          fs.readFileSync(full, "utf8"),
          { includeRequire: false, includeTypeOnly: false },
        );
        if (hasLexAnomaly) {
          parseErrors.push(`${rel}: unparseable module during bare-import scan`);
          continue;
        }
        if (unresolvableDynamicCount > 0) {
          parseErrors.push(`${rel}: contains ${unresolvableDynamicCount} unresolvable dynamic import(s)`);
        }
        const seen = new Set();
        for (const s of specifiers) {
          const spec = s.cleanSpec;
          if (!spec || spec.startsWith(".") || spec.startsWith("/") || NODE_BUILTINS.has(spec)) continue;
          const pkgName = packageNameFromSpecifier(spec);
          if (!Object.prototype.hasOwnProperty.call(declaredDeps, pkgName) && !seen.has(spec)) {
            seen.add(spec);
            missing.push(`${rel} -> ${spec}`);
          }
        }
      }
    }
  };
  walkMjs(outDir);
  if (parseErrors.length > 0) {
    throw new Error(`Cloud bundle bare-import scan failed (fail-closed):\n${parseErrors.join("\n")}`);
  }
  if (missing.length > 0) {
    throw new Error(`Cloud bundle imports undeclared bare package(s) missing from dist/cloud/wxtz-api/package.json:\n${missing.join("\n")}`);
  }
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

function computeMetafileTelemetry(metafile) {
  const outputs = metafile?.outputs ?? {};
  let totalMetaOutputBytes = 0;
  let totalMetaInputBytes = 0;
  for (const out of Object.values(outputs)) {
    totalMetaOutputBytes += out.bytes ?? 0;
    for (const info of Object.values(out.inputs ?? {})) {
      totalMetaInputBytes += info?.bytesInOutput ?? 0;
    }
  }
  const entryKey = Object.keys(outputs).find((k) => Boolean(outputs[k]?.entryPoint));
  const eagerSeen = new Set();
  const stack = entryKey ? [entryKey] : [];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (eagerSeen.has(cur) || !outputs[cur]) continue;
    eagerSeen.add(cur);
    for (const imp of outputs[cur].imports ?? []) {
      if (!imp.external && imp.kind === "import-statement" && outputs[imp.path]) stack.push(imp.path);
    }
  }
  let eagerColdStartBytes = 0;
  for (const key of eagerSeen) eagerColdStartBytes += outputs[key].bytes ?? 0;
  return { eagerColdStartBytes, glueBytes: totalMetaOutputBytes - totalMetaInputBytes };
}

export function buildCloudArtifact(opts = {}) {
  const outDir = opts.outDir ? path.resolve(opts.outDir) : OUT_DIR;
  const entryPoint = opts.entryFile ? path.resolve(opts.entryFile) : path.join(ROOT, "packages/cloud/src/cloudEntry.ts");
  const maxColdStartMs = Number(opts.maxColdStartMs ?? 150);
  const declaredDeps = readExternalRuntimeDeps(["packages/shared/package.json", "packages/cloud/package.json"]);
  const sharedAbsMap = loadSharedSubpathAbsMap();

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const result = esbuild.buildSync({
    entryPoints: { entry: entryPoint },
    bundle: true,
    minify: true,
    splitting: true,
    treeShaking: true,
    format: "esm",
    platform: "node",
    target: "node20.19",
    charset: "utf8",
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    chunkNames: "chunks/[name]-[hash]",
    external: Object.keys(declaredDeps),
    alias: Object.fromEntries(sharedAbsMap),
    metafile: true,
    legalComments: "none",
    logLevel: "silent",
    absWorkingDir: ROOT,
  });

  assertNoBlacklistedBundleInputs(result.metafile, ROOT);
  const emittedAbsFiles = [...new Set(
    Object.values(result.metafile.outputs ?? {}).flatMap((o) =>
      Object.entries(o.inputs ?? {}).filter(([, info]) => info.bytesInOutput > 0).map(([k]) => path.resolve(ROOT, k)),
    ),
  )];
  assertNoUncheckedSourceRequires(emittedAbsFiles, declaredDeps);
  assertNoUndeclaredBareImports(outDir, declaredDeps);

  const emittedRel = Object.values(result.metafile.outputs ?? {}).flatMap((o) =>
    Object.entries(o.inputs ?? {}).filter(([, info]) => info.bytesInOutput > 0).map(([k]) => k),
  );
  const emittedSet = new Set(emittedRel);
  const prunedFiles = Object.keys(result.metafile.inputs ?? {})
    .filter((k) => !emittedSet.has(k))
    .map((k) => path.relative(ROOT, path.resolve(ROOT, k)).replace(/\\/g, "/"))
    .sort();

  const routeChunksDir = path.join(outDir, "chunks");
  const chunkFiles = fs.existsSync(routeChunksDir) ? fs.readdirSync(routeChunksDir).filter((f) => f.endsWith(".mjs")) : [];
  if (!opts.entryFile) {
    const missingChunks = EXPECTED_ROUTE_CHUNK_NAMES.filter((name) => !chunkFiles.some((f) => f.startsWith(`${name}-`)));
    if (missingChunks.length > 0) {
      throw new Error(`Cloud bundle missing expected lazy route chunk(s): ${missingChunks.join(", ")}`);
    }
  }

  fs.writeFileSync(path.join(outDir, "index.js"), `"use strict";
let entryPromise = null;
function loadEntry() {
  if (!entryPromise) entryPromise = import("./entry.mjs").catch((err) => { entryPromise = null; throw err; });
  return entryPromise;
}
exports.doctor = async function doctor() { return (await loadEntry()).doctor(); };
exports.main = async function main(event, context) { return (await loadEntry()).main(event, context); };
`, "utf8");

  fs.writeFileSync(path.join(outDir, "package.json"), JSON.stringify({
    name: "wxtz-api", version: "0.1.0", private: true, main: "index.js", engines: { node: ">=20.19.0" },
    dependencies: declaredDeps,
  }, null, 2) + "\n", "utf8");

  const { totalBytes, dirBreakdown } = computeDirBreakdown(outDir);
  const { eagerColdStartBytes, glueBytes } = computeMetafileTelemetry(result.metafile);
  const maxBytes = CLOUD_BUNDLE_HARD_CAP_BYTES;
  if (totalBytes > maxBytes) throw new Error(`Cloud bundle size ${totalBytes} bytes exceeds ${CLOUD_BUNDLE_HARD_CAP_BYTES / 1024} KiB limit (${maxBytes} bytes)`);
  const headroomBytes = maxBytes - totalBytes;

  const probeEnv = { ...process.env, NODE_ENV: process.env.NODE_ENV === "production" ? "test" : (process.env.NODE_ENV ?? "test") };
  const coldProbe = execFileSync(process.execPath, [
    "-e",
    `const t0=performance.now();const fn=require(${JSON.stringify(path.join(outDir, "index.js"))});fn.main({action:"__doctor"}).then((r)=>{const coldMs=Number((performance.now()-t0).toFixed(2));if(!r.ok||!r.data.ok)process.exit(1);console.log(JSON.stringify({ok:true,coldMs,data:r.data}));}).catch((e)=>{console.error(e);process.exit(1);});`,
  ], { encoding: "utf8", env: probeEnv });
  const probeResult = JSON.parse(coldProbe.trim());
  if (probeResult.coldMs > maxColdStartMs) throw new Error(`Cloud bundle cold start ${probeResult.coldMs}ms exceeds ${maxColdStartMs}ms budget`);

  return {
    ok: true,
    outDir,
    totalBytes,
    totalKb: Number((totalBytes / 1024).toFixed(2)),
    maxBytes,
    headroomBytes,
    headroomKb: Number((headroomBytes / 1024).toFixed(2)),
    eagerColdStartBytes,
    glueBytes,
    coldStartMs: probeResult.coldMs,
    collections: probeResult.data.collections,
    routeChunks: chunkFiles.sort(),
    prunedFiles,
    dirBreakdown,
  };
}

if (Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  console.log(JSON.stringify(buildCloudArtifact(), null, 2));
}

#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG_DIR = path.join(ROOT, "packages/doudian-copilot");
const SHARED_DOUDIAN_DIR = path.join(ROOT, "packages/shared/src/doudian");
const OUT_DIR = path.join(ROOT, "dist/doudian-copilot");

const SHARED_CORE_MAP = {
  "src/core/types.ts": path.join(SHARED_DOUDIAN_DIR, "types.ts"),
  "src/core/extractors.ts": path.join(SHARED_DOUDIAN_DIR, "extractors.ts"),
  "src/core/autonomy.ts": path.join(SHARED_DOUDIAN_DIR, "autonomy.ts"),
};

function resolveSourceAbs(relTs) {
  return SHARED_CORE_MAP[relTs] ?? path.join(PKG_DIR, relTs);
}

const CONTENT_IIFE_MODULES = [
  "src/core/extractors.ts",
  "src/core/autonomy.ts",
  "src/content/domPrimitives.ts",
  "src/content/onlinePost.ts",
  "src/content/scrapers.ts",
  "src/content/domBridge.ts",
];

function stripTs(absPath) {
  return stripTypeScriptTypes(fs.readFileSync(absPath, "utf8"), { mode: "strip" }).replace(/^[ \t]+$/gm, "");
}

function stripImportsAndExportsForIife(js) {
  const out = [];
  let skipImport = false;
  let skipExport = false;
  for (const line of js.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (skipImport) {
      if (/from\s+["'][^"']+["']\s*;?\s*$/.test(trimmed) || /^["'][^"']+["']\s*;?\s*$/.test(trimmed)) skipImport = false;
      continue;
    }
    if (skipExport) {
      if (/\}\s*(?:from\s+["'][^"']+["'])?\s*;?\s*$/.test(trimmed)) skipExport = false;
      continue;
    }
    if (/^import\s+/.test(trimmed)) {
      if (!/from\s+["'][^"']+["']\s*;?\s*$/.test(trimmed) && !/^import\s+["'][^"']+["']\s*;?\s*$/.test(trimmed)) {
        skipImport = true;
      }
      continue;
    }
    if (/^export\s+\{/.test(trimmed)) {
      if (!/\}\s*(?:from\s+["'][^"']+["'])?\s*;?\s*$/.test(trimmed)) skipExport = true;
      continue;
    }
    out.push(line.replace(/^(\s*)export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/, "$1"));
  }
  return out.join("\n");
}

function walkFiles(dir, predicate) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(full, predicate));
    else if (ent.isFile() && predicate(full)) out.push(full);
  }
  return out.sort();
}

function rewriteEsmSpecifiers(js, outAbs) {
  let vendorRel = path.relative(path.dirname(outAbs), path.join(OUT_DIR, "vendor/douyinCsvParse.js")).split(path.sep).join("/");
  if (!vendorRel.startsWith(".")) vendorRel = `./${vendorRel}`;
  return js
    .replace(/(from\s+["'])([^"']+\/douyinCsvParse\.js)(["'])/g, `$1${vendorRel}$3`)
    .replace(/(from\s+["'][^"']+)\.ts(["'])/g, "$1.js$2")
    .replace(/(import\s+["'][^"']+)\.ts(["'])/g, "$1.js$2");
}

function verifyRelativeImportsResolve(outAbs) {
  const baseDir = path.dirname(outAbs);
  for (const m of fs.readFileSync(outAbs, "utf8").matchAll(/(?:from|import)\s+["'](\.[^"']+)["']/g)) {
    if (!fs.existsSync(path.resolve(baseDir, m[1]))) {
      throw new Error(`Broken relative ESM import in ${path.relative(OUT_DIR, outAbs)}: ${m[1]}`);
    }
  }
}

export function buildCopilotExtension() {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT_DIR, "vendor"), { recursive: true });
  fs.mkdirSync(path.join(OUT_DIR, "icons"), { recursive: true });

  for (const sz of [16, 48, 128]) {
    fs.copyFileSync(path.join(PKG_DIR, "icons", `icon${sz}.png`), path.join(OUT_DIR, "icons", `icon${sz}.png`));
  }

  fs.copyFileSync(path.join(ROOT, "packages/admin/src/douyinCsvParse.js"), path.join(OUT_DIR, "vendor/douyinCsvParse.js"));

  const esmJsAbsPaths = [path.join(OUT_DIR, "vendor/douyinCsvParse.js")];
  for (const subdir of ["core", "background", "sidepanel"]) {
    for (const srcAbs of walkFiles(path.join(PKG_DIR, "src", subdir), (f) => f.endsWith(".ts") && !f.endsWith(".d.ts"))) {
      const relFromPkg = path.relative(PKG_DIR, srcAbs).split(path.sep).join("/");
      const actualSrc = resolveSourceAbs(relFromPkg);
      const outAbs = path.join(OUT_DIR, path.relative(path.join(PKG_DIR, "src"), srcAbs).replace(/\.ts$/, ".js"));
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, rewriteEsmSpecifiers(stripTs(actualSrc), outAbs), "utf8");
      esmJsAbsPaths.push(outAbs);
    }
  }

  for (const [entry, target] of [
    ["background.js", "./background/serviceWorker.js"],
    ["sidepanel.js", "./sidepanel/sidepanel.js"],
  ]) {
    const abs = path.join(OUT_DIR, entry);
    fs.writeFileSync(abs, `import "${target}";\n`, "utf8");
    esmJsAbsPaths.push(abs);
  }
  fs.copyFileSync(path.join(PKG_DIR, "src/sidepanel/sidepanel.html"), path.join(OUT_DIR, "sidepanel.html"));
  fs.copyFileSync(path.join(PKG_DIR, "src/sidepanel/sidepanel.css"), path.join(OUT_DIR, "sidepanel.css"));

  const contentParts = CONTENT_IIFE_MODULES.map((relTs) => {
    const abs = resolveSourceAbs(relTs);
    if (!fs.existsSync(abs)) throw new Error(`Missing content IIFE module: ${relTs}`);
    return `// --- ${relTs} ---\n` + stripImportsAndExportsForIife(stripTs(abs));
  });
  const contentIife = `(() => {\n"use strict";\n${contentParts.join("\n\n")}\n})();\n`;
  fs.writeFileSync(path.join(OUT_DIR, "content.js"), contentIife, "utf8");
  new vm.Script(contentIife, { filename: "dist/doudian-copilot/content.js" });

  const adminBridgeAbs = path.join(PKG_DIR, "src/content/adminBridge.ts");
  if (!fs.existsSync(adminBridgeAbs)) throw new Error("Missing admin bridge module: src/content/adminBridge.ts");
  const adminBridgeJs = stripImportsAndExportsForIife(stripTs(adminBridgeAbs));
  fs.writeFileSync(path.join(OUT_DIR, "adminBridge.js"), adminBridgeJs + "\n", "utf8");
  new vm.Script(adminBridgeJs, { filename: "dist/doudian-copilot/adminBridge.js" });

  const manifest = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "manifest.json"), "utf8"));
  fs.writeFileSync(path.join(OUT_DIR, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const allEmittedJs = walkFiles(OUT_DIR, (f) => f.endsWith(".js"));
  for (const abs of allEmittedJs) execFileSync(process.execPath, ["--check", abs], { stdio: "pipe" });
  for (const abs of esmJsAbsPaths) verifyRelativeImportsResolve(abs);

  const requiredAssets = [
    manifest.background.service_worker,
    manifest.side_panel.default_path,
    ...manifest.content_scripts.flatMap((c) => c.js),
    ...Object.values(manifest.icons),
  ];
  for (const rel of requiredAssets) {
    if (!fs.existsSync(path.join(OUT_DIR, rel))) throw new Error(`Missing manifest asset in dist/doudian-copilot: ${rel}`);
  }

  const totalBytes = walkFiles(OUT_DIR, () => true).reduce((sum, abs) => sum + fs.statSync(abs).size, 0);
  return {
    ok: true,
    outDir: OUT_DIR,
    manifestVersion: manifest.manifest_version,
    totalBytes,
    totalKb: Number((totalBytes / 1024).toFixed(2)),
    jsFilesChecked: allEmittedJs.length,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(buildCopilotExtension(), null, 2));
}

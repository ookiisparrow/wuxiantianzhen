#!/usr/bin/env node
/**
 * Builds the standalone unpacked Chrome MV3 extension (`dist/doudian-copilot/`) with zero external npm dependencies.
 * Uses Node v22 native `module.stripTypeScriptTypes`:
 *  - Emits native ES modules for `background.js`, `sidepanel.js`, `core/*.js`, and `vendor/douyinCsvParse.js`;
 *  - Emits a single self-contained classic IIFE `content.js` (inlining `extractors.ts` + `domBridge.ts`);
 *  - Generates crisp `#293B63` PNG icons (16/48/128 px) via Node stdlib `zlib`;
 *  - Runs `node --check` on every emitted JS artifact and verifies every path referenced in `manifest.json`.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG_DIR = path.join(ROOT, "packages/doudian-copilot");
const OUT_DIR = path.join(ROOT, "dist/doudian-copilot");

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/** Generates a crisp `#293B63` slate-indigo rounded-badge PNG icon with a clean white craft-loom diamond glyph. */
function generateIconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const radius = Math.max(2, Math.floor(size * 0.22));
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const outerDiamond = size * 0.30;
  const innerDiamond = size * 0.14;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      // Rounded-square corner clip
      const dxCorner = Math.max(0, radius - x, x - (size - 1 - radius));
      const dyCorner = Math.max(0, radius - y, y - (size - 1 - radius));
      const outside = dxCorner * dxCorner + dyCorner * dyCorner > radius * radius;
      if (outside) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }
      const manhattan = Math.abs(x - cx) + Math.abs(y - cy);
      const isRing = manhattan <= outerDiamond && manhattan >= innerDiamond;
      if (isRing) {
        raw[px] = 255;
        raw[px + 1] = 255;
        raw[px + 2] = 255;
        raw[px + 3] = 255;
      } else {
        // Slate Indigo (#293B63)
        raw[px] = 0x29;
        raw[px + 1] = 0x3b;
        raw[px + 2] = 0x63;
        raw[px + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function stripTs(absPath) {
  const ts = fs.readFileSync(absPath, "utf8");
  return stripTypeScriptTypes(ts, { mode: "strip" }).replace(/^[ \t]+$/gm, "");
}

function stripImportsAndExportsForIife(js) {
  // Remove multi-line or single-line `import ... from "...";` and strip leading `export ` declarations
  return js
    .replace(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "");
}

export function buildCopilotExtension() {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT_DIR, "core"), { recursive: true });
  fs.mkdirSync(path.join(OUT_DIR, "vendor"), { recursive: true });
  fs.mkdirSync(path.join(OUT_DIR, "icons"), { recursive: true });
  fs.mkdirSync(path.join(PKG_DIR, "icons"), { recursive: true });

  // 1. Icons (16, 48, 128)
  for (const sz of [16, 48, 128]) {
    const png = generateIconPng(sz);
    fs.writeFileSync(path.join(PKG_DIR, "icons", `icon${sz}.png`), png);
    fs.writeFileSync(path.join(OUT_DIR, "icons", `icon${sz}.png`), png);
  }

  // 2. Core ESM modules
  const typesJs = stripTs(path.join(PKG_DIR, "src/core/types.ts")).replace(/\.ts(["'])/g, ".js$1");
  const extractorsJs = stripTs(path.join(PKG_DIR, "src/core/extractors.ts")).replace(/\.ts(["'])/g, ".js$1");
  const autonomyJs = stripTs(path.join(PKG_DIR, "src/core/autonomy.ts")).replace(/\.ts(["'])/g, ".js$1");
  fs.writeFileSync(path.join(OUT_DIR, "core/types.js"), typesJs, "utf8");
  fs.writeFileSync(path.join(OUT_DIR, "core/extractors.js"), extractorsJs, "utf8");
  fs.writeFileSync(path.join(OUT_DIR, "core/autonomy.js"), autonomyJs, "utf8");

  // 3. Single-source vendor copy of zero-dep .xlsx/CSV parser from packages/admin
  fs.copyFileSync(
    path.join(ROOT, "packages/admin/src/douyinCsvParse.js"),
    path.join(OUT_DIR, "vendor/douyinCsvParse.js"),
  );

  // 4. Background Service Worker (MV3 ESM)
  const bgJs = stripTs(path.join(PKG_DIR, "src/background/serviceWorker.ts"))
    .replace(/from\s+["']\.\.\/core\/([^"']+)\.ts["']/g, 'from "./core/$1.js"');
  fs.writeFileSync(path.join(OUT_DIR, "background.js"), bgJs, "utf8");

  // 5. Side-Panel UI (HTML, CSS, ESM JS)
  const sidepanelJs = stripTs(path.join(PKG_DIR, "src/sidepanel/sidepanel.ts"))
    .replace(/from\s+["']\.\.\/core\/([^"']+)\.ts["']/g, 'from "./core/$1.js"')
    .replace(/from\s+["']\.\.\/\.\.\/\.\.\/admin\/src\/douyinCsvParse\.js["']/g, 'from "./vendor/douyinCsvParse.js"');
  fs.writeFileSync(path.join(OUT_DIR, "sidepanel.js"), sidepanelJs, "utf8");
  fs.copyFileSync(path.join(PKG_DIR, "src/sidepanel/sidepanel.html"), path.join(OUT_DIR, "sidepanel.html"));
  fs.copyFileSync(path.join(PKG_DIR, "src/sidepanel/sidepanel.css"), path.join(OUT_DIR, "sidepanel.css"));

  // 6. Self-contained Classic IIFE content script (extractors + autonomy + domBridge)
  const bridgeJs = stripTs(path.join(PKG_DIR, "src/content/domBridge.ts"));
  const contentIife =
    "(() => {\n" +
    '"use strict";\n' +
    stripImportsAndExportsForIife(extractorsJs) +
    "\n" +
    stripImportsAndExportsForIife(autonomyJs) +
    "\n" +
    stripImportsAndExportsForIife(bridgeJs) +
    "\n})();\n";
  fs.writeFileSync(path.join(OUT_DIR, "content.js"), contentIife, "utf8");

  // 7. Manifest
  const manifestRaw = fs.readFileSync(path.join(PKG_DIR, "manifest.json"), "utf8");
  const manifest = JSON.parse(manifestRaw);
  fs.writeFileSync(path.join(OUT_DIR, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  // 8. Verify syntax of every emitted JS file & verify every manifest asset exists
  const jsFiles = [
    "background.js",
    "content.js",
    "sidepanel.js",
    "core/types.js",
    "core/extractors.js",
    "core/autonomy.js",
    "vendor/douyinCsvParse.js",
  ];
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ["--check", path.join(OUT_DIR, rel)], { stdio: "pipe" });
  }
  const requiredAssets = [
    manifest.background.service_worker,
    manifest.side_panel.default_path,
    ...manifest.content_scripts.flatMap((c) => c.js),
    ...Object.values(manifest.icons),
  ];
  for (const rel of requiredAssets) {
    const abs = path.join(OUT_DIR, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing manifest asset in dist/doudian-copilot: ${rel}`);
    }
  }

  let totalBytes = 0;
  const walkBytes = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkBytes(full);
      else if (ent.isFile()) totalBytes += fs.statSync(full).size;
    }
  };
  walkBytes(OUT_DIR);

  return {
    ok: true,
    outDir: OUT_DIR,
    manifestVersion: manifest.manifest_version,
    totalBytes,
    totalKb: Number((totalBytes / 1024).toFixed(2)),
    jsFilesChecked: jsFiles.length,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = buildCopilotExtension();
  console.log(JSON.stringify(result, null, 2));
}

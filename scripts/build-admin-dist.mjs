#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADMIN_ROOT = path.join(ROOT, "packages/admin");
const OUT_DIR = path.join(ROOT, ".local-dev/admin-dist");
const ALLOWED_SRC_EXTS = new Set([".js", ".css", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".woff2", ".json"]);

function copySrcRecursive(srcDir, destDir, stats) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (ent.name === "__tests__" || ent.name.startsWith(".")) continue;
    const from = path.join(srcDir, ent.name);
    const to = path.join(destDir, ent.name);
    if (ent.isDirectory()) {
      copySrcRecursive(from, to, stats);
      continue;
    }
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (ext === ".mjs") {
      throw new Error(`Forbidden browser .mjs file in packages/admin/src: ${path.relative(ROOT, from)} (use .js for CloudBase Static Hosting MIME safety)`);
    }
    if (!ALLOWED_SRC_EXTS.has(ext)) continue;
    fs.copyFileSync(from, to);
    stats.files += 1;
    stats.bytes += fs.statSync(to).size;
  }
}

export function buildAdminDist(outDir = OUT_DIR) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const indexSrc = path.join(ADMIN_ROOT, "index.html");
  const indexDst = path.join(outDir, "index.html");
  fs.copyFileSync(indexSrc, indexDst);
  const stats = { files: 1, bytes: fs.statSync(indexDst).size };
  copySrcRecursive(path.join(ADMIN_ROOT, "src"), path.join(outDir, "src"), stats);
  return {
    ok: true,
    outDir,
    files: stats.files,
    totalBytes: stats.bytes,
    totalKb: Number((stats.bytes / 1024).toFixed(2)),
  };
}

if (Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  console.log(JSON.stringify(buildAdminDist(), null, 2));
}

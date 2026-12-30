#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scopeDir = path.join(ROOT, "node_modules", "@wxtz");
fs.mkdirSync(scopeDir, { recursive: true });

const packagesDir = path.join(ROOT, "packages");
const entries = fs.existsSync(packagesDir)
  ? fs.readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  : [];
for (const entry of entries) {
  if (!entry.isDirectory()) continue;
  const pkg = entry.name;
  const target = path.join(packagesDir, pkg);
  const pkgJsonPath = path.join(target, "package.json");
  if (!fs.existsSync(pkgJsonPath)) continue;
  const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  if (pkgJson?.name !== `@wxtz/${pkg}`) continue;
  const linkPath = path.join(scopeDir, pkg);
  const relTarget = path.relative(scopeDir, target);
  try {
    const st = fs.lstatSync(linkPath);
    if (st.isSymbolicLink() && fs.readlinkSync(linkPath) === relTarget) {
      continue;
    }
    if (st.isSymbolicLink() || st.isDirectory() || st.isFile()) {
      fs.rmSync(linkPath, { recursive: true, force: true });
    }
  } catch {
  }
  try {
    fs.symlinkSync(relTarget, linkPath, "dir");
  } catch (err) {
    if (!(err && err.code === "EEXIST" && fs.readlinkSync(linkPath) === relTarget)) {
      throw err;
    }
  }
}

console.log("[link:workspaces] OK — linked @wxtz/* packages.");

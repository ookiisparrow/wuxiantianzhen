#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scopeDir = path.join(ROOT, "node_modules", "@wxtz");
fs.mkdirSync(scopeDir, { recursive: true });

for (const pkg of ["shared", "cloud", "admin", "mp-buyer", "mp-weaver", "doudian-copilot", "workstation"]) {
  const target = path.join(ROOT, "packages", pkg);
  const linkPath = path.join(scopeDir, pkg);
  if (!fs.existsSync(target)) continue;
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

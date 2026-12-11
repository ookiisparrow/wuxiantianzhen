#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BINARY_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".woff", ".woff2", ".ttf", ".pdf", ".zip"]);
const FORBIDDEN = [
  { label: "Legacy CloudBase envId", token: "cloudbase-d4gcssqbv06865479" },
  { label: "Retired staging CloudBase envId", token: "gengduomi-d2gx44r3jda1fb1c4" },
  { label: "Legacy MiniProgram appId", token: "wxcbd2fb68b81bcfb1" },
  { label: "Legacy package scope", token: "@ldrw/" },
];

const SCAN_DIRS = ["packages", "scripts", ".agents", "AGENTS.md", "README.md", "package.json", "cloudbaserc.json", "cloudbaserc.prod.json"];
const IGNORE_DIRS = new Set(["node_modules", "dist", ".git", "docs", "archive"]);

const hits = [];

function scanFile(filePath) {
  const rel = path.relative(ROOT, filePath).replace(/\\/g, "/");
  if (rel === "scripts/guard-env.mjs") return;
  if (BINARY_EXTS.has(path.extname(filePath).toLowerCase())) return;
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return;
  }
  for (const rule of FORBIDDEN) {
    if (content.includes(rule.token)) {
      hits.push({ file: rel, label: rule.label, token: rule.token });
    }
  }
  if (/^packages\/mp-(buyer|weaver)\/app\.ts$/.test(rel)) {
    if (/localDev\s*:\s*\{[^}]*enabled\s*:\s*true/.test(content)) {
      hits.push({
        file: rel,
        label: "Hardcoded localDev.enabled: true in MiniProgram app.ts (must gate via envVersion === 'develop')",
        token: "localDev.enabled: true",
      });
    }
  }
}

function walk(target) {
  if (!fs.existsSync(target)) return;
  const st = fs.statSync(target);
  if (st.isFile()) {
    scanFile(target);
    return;
  }
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    walk(path.join(target, entry.name));
  }
}

for (const entry of SCAN_DIRS) {
  walk(path.join(ROOT, entry));
}

const releaseMode = process.argv.includes("--release");
const releaseIssues = [];

if (releaseMode) {
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
  const weaverCfg = readJson("packages/mp-weaver/project.config.json");
  const buyerCfg = readJson("packages/mp-buyer/project.config.json");
  if (!weaverCfg.appid || weaverCfg.appid === "touristappid") {
    releaseIssues.push("packages/mp-weaver/project.config.json: missing production appid");
  }
  if (!buyerCfg.appid || buyerCfg.appid === "touristappid") {
    releaseIssues.push("packages/mp-buyer/project.config.json: missing production appid");
  }
  if (weaverCfg.appid && buyerCfg.appid && weaverCfg.appid === buyerCfg.appid) {
    releaseIssues.push(`packages/mp-weaver and packages/mp-buyer share identical WeChat AppID (${weaverCfg.appid})`);
  }
  if (weaverCfg?.setting?.urlCheck === false) {
    releaseIssues.push("packages/mp-weaver/project.config.json: setting.urlCheck must not be false in release");
  }
  if (buyerCfg?.setting?.urlCheck === false) {
    releaseIssues.push("packages/mp-buyer/project.config.json: setting.urlCheck must not be false in release");
  }

  for (const appRel of ["packages/mp-weaver/app.ts", "packages/mp-buyer/app.ts"]) {
    const src = fs.readFileSync(path.join(ROOT, appRel), "utf8");
    const envM = /cloudEnvId:\s*["']([^"']*)["']/.exec(src);
    if (!envM || !envM[1].trim() || /PLACEHOLDER|replace/i.test(envM[1])) {
      releaseIssues.push(`${appRel}: cloudEnvId is empty or placeholder`);
    }
    const tplMatches = src.match(/TPL_[A-Z0-9_]*PLACEHOLDER/g);
    if (tplMatches && tplMatches.length > 0) {
      releaseIssues.push(`${appRel}: unreplaced subscribe template placeholders (${[...new Set(tplMatches)].join(", ")})`);
    }
  }

  for (const rcRel of ["cloudbaserc.json", "cloudbaserc.prod.json"]) {
    const abs = path.join(ROOT, rcRel);
    if (!fs.existsSync(abs)) continue;
    const rc = JSON.parse(fs.readFileSync(abs, "utf8"));
    if (!rc.envId || /PLACEHOLDER|replace-before-deploy/i.test(String(rc.envId))) {
      releaseIssues.push(`${rcRel}: envId is empty or placeholder (${rc.envId ?? ""})`);
    }
  }
}

if (hits.length > 0) {
  console.error("[guard:env] FAILED — forbidden legacy identifiers detected:");
  for (const h of hits) {
    console.error(`  - ${h.file}: ${h.label} (${h.token})`);
  }
  process.exit(1);
}

if (releaseIssues.length > 0) {
  console.error("[guard:env] FAILED (--release) — release blockers detected:");
  for (const issue of releaseIssues) {
    console.error(`  - ${issue}`);
  }
  process.exit(1);
}

console.log(releaseMode ? "[guard:env] OK — zero legacy identifiers and release checks passed." : "[guard:env] OK — zero legacy environment identifiers found.");

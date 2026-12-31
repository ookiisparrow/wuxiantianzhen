#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { collectChangedRepoFiles, parseBaseFlag } from "./diff-base.mjs";

let parsedCli;
try {
  parsedCli = parseArgs({
    args: process.argv.slice(2),
    options: {
      release: { type: "boolean", default: false },
      base: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
} catch (err) {
  console.error(`[guard:env] Invalid CLI arguments: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
const releaseMode = Boolean(parsedCli.values.release);
const explicitBaseArgs = parsedCli.values.base !== undefined ? ["--base", parsedCli.values.base] : [];

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BINARY_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".woff", ".woff2", ".ttf", ".pdf", ".zip"]);
const FORBIDDEN = [
  { label: "Legacy CloudBase envId — replace with cloud1-d8g0zdtwsc86f0ed8", token: "cloudbase-d4gcssqbv06865479" },
  { label: "Retired staging CloudBase envId — replace with cloud1-d8g0zdtwsc86f0ed8", token: "gengduomi-d2gx44r3jda1fb1c4" },
  { label: "Legacy MiniProgram appId", token: "wxcbd2fb68b81bcfb1" },
  { label: "Legacy package scope — replace with @wxtz/", token: "@ldrw/" },
];
const TRACKED_SENSITIVE_FILES = [
  ".env.local",
  ".env.cloud.local",
  ".local-dev/cloudbaserc.prod.deploy.json",
];
const ALLOWED_TRACKED_MD_EXACT = new Set([
  "AGENTS.md",
  "CHANGELOG.md",
  "CLAUDE.md",
  "README.md",
  "design/DESIGN.md",
]);
const ALLOWED_TRACKED_MD_PATTERNS = [
  /^\.github\/.+\.md$/i,
  /^\.agents\/.+\.md$/i,
  /^docs\/\d{2}-[^/]+\.md$/i,
  /^docs\/(?:blueprints|research|review)\/.+\.md$/i,
  /^formal\/[^/]+\/README\.md$/i,
];

function isAllowedTrackedMarkdownPath(relPath) {
  const norm = String(relPath ?? "").replace(/\\/g, "/");
  if (!/\.md$/i.test(norm) || norm.startsWith("archive/")) return true;
  if (ALLOWED_TRACKED_MD_EXACT.has(norm)) return true;
  return ALLOWED_TRACKED_MD_PATTERNS.some((re) => re.test(norm));
}
const EXPECTED_PROD_WEAVER_APPID = "wx54503a5b14130683";
const EXPECTED_PROD_CLOUDBASE_ENV_ID = "cloud1-d8g0zdtwsc86f0ed8";

const SCAN_DIRS = ["packages", "scripts", ".agents", ".github", "AGENTS.md", "CLAUDE.md", "README.md", "package.json", "cloudbaserc.json", "cloudbaserc.prod.json"];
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
  if (rel !== "AGENTS.md" && /(?:from|import)\s*\(?["'][^"']*archive\/|(?:\.\.\/)+archive\//.test(content)) {
    hits.push({
      file: rel,
      label: "Forbidden reference into read-only archive/ directory (see AGENTS.md §1)",
      token: "archive/",
    });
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

function normalizeCloudbaseManifest(raw) {
  const { $comment: _ignored, ...rest } = raw ?? {};
  return rest;
}

function findManifestDiffFields(a, b, prefix = "") {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    return keys.flatMap((k) => findManifestDiffFields(a[k], b[k], prefix ? `${prefix}.${k}` : k));
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    return a.flatMap((item, idx) => findManifestDiffFields(item, b[idx], `${prefix}[${idx}]`));
  }
  return [`${prefix || "root"} (${JSON.stringify(a)} !== ${JSON.stringify(b)})`];
}

{
  const devRcPath = path.join(ROOT, "cloudbaserc.json");
  const prodRcPath = path.join(ROOT, "cloudbaserc.prod.json");
  if (fs.existsSync(devRcPath) && fs.existsSync(prodRcPath)) {
    const devRc = normalizeCloudbaseManifest(JSON.parse(fs.readFileSync(devRcPath, "utf8")));
    const prodRc = normalizeCloudbaseManifest(JSON.parse(fs.readFileSync(prodRcPath, "utf8")));
    const diffs = findManifestDiffFields(devRc, prodRc);
    if (diffs.length > 0) {
      hits.push({
        file: "cloudbaserc.json <-> cloudbaserc.prod.json",
        label: `CloudBase manifests drifted — keep cloudbaserc.json and cloudbaserc.prod.json identical on wxtz-api config: ${diffs.join("; ")}`,
        token: diffs[0],
      });
    }
  }
}

{
  const weaverCfgPath = path.join(ROOT, "packages/mp-weaver/project.config.json");
  if (fs.existsSync(weaverCfgPath)) {
    const weaverCfg = JSON.parse(fs.readFileSync(weaverCfgPath, "utf8"));
    if (weaverCfg?.appid !== EXPECTED_PROD_WEAVER_APPID) {
      hits.push({
        file: "packages/mp-weaver/project.config.json",
        label: `Expected production weaver appid ${EXPECTED_PROD_WEAVER_APPID}`,
        token: String(weaverCfg?.appid ?? ""),
      });
    }
  }
  const prodRcPath = path.join(ROOT, "cloudbaserc.prod.json");
  if (fs.existsSync(prodRcPath)) {
    const prodRc = JSON.parse(fs.readFileSync(prodRcPath, "utf8"));
    if (prodRc?.envId !== EXPECTED_PROD_CLOUDBASE_ENV_ID) {
      hits.push({
        file: "cloudbaserc.prod.json",
        label: `Expected production CloudBase envId ${EXPECTED_PROD_CLOUDBASE_ENV_ID}`,
        token: String(prodRc?.envId ?? ""),
      });
    }
  }
}

if (fs.existsSync(path.join(ROOT, ".git"))) {
  try {
    const out = execFileSync("git", ["ls-files", "--", ...TRACKED_SENSITIVE_FILES], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const secretPath of out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
      hits.push({
        file: secretPath,
        label: `Sensitive local secret file is tracked in Git — run \`git rm --cached ${secretPath}\``,
        token: secretPath,
      });
    }
  } catch (err) {
    const detail = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
    console.error(`[guard:env] FAILED — git ls-files tracked-secret check errored (fail-closed): ${detail}`);
    process.exit(1);
  }
  try {
    const trackedOut = execFileSync("git", ["-c", "core.quotepath=false", "ls-files", "-z"], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const trackedPath of trackedOut.split("\0").filter(Boolean)) {
      if (!isAllowedTrackedMarkdownPath(trackedPath)) {
        hits.push({
          file: trackedPath,
          label: "Unauthorized tracked Markdown path (allowed: root AGENTS/CHANGELOG/CLAUDE/README, design/DESIGN.md, .github/, .agents/, docs/NN-*.md, docs/{blueprints,research,review}/, formal/*/README.md)",
          token: trackedPath,
        });
      }
    }
  } catch (err) {
    const detail = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
    console.error(`[guard:env] FAILED — git ls-files tracked-markdown whitelist check errored (fail-closed): ${detail}`);
    process.exit(1);
  }
}

if (fs.existsSync(path.join(ROOT, ".git")) && fs.existsSync(path.join(ROOT, "archive"))) {
  const explicitBase = parseBaseFlag(explicitBaseArgs, process.env);
  const archiveChanged = collectChangedRepoFiles(ROOT, {
    explicitBase,
    env: process.env,
    includeDeleted: true,
    pathspecs: ["archive"],
  });
  if (archiveChanged.entries.length > 0) {
    const first = archiveChanged.entries[0];
    hits.push({
      file: "archive/",
      label: `Read-only historical archive modified in ${archiveChanged.scope} (revert changes to archive/ per AGENTS.md §1)`,
      token: `${first.status} ${first.path} (${first.source})`,
    });
  }
}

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
  for (const [cfgRel, cfg] of [
    ["packages/mp-weaver/project.config.json", weaverCfg],
    ["packages/mp-buyer/project.config.json", buyerCfg],
  ]) {
    const ignoreRules = Array.isArray(cfg?.packOptions?.ignore) ? cfg.packOptions.ignore : [];
    const ignoresTests = ignoreRules.some((r) => r?.type === "folder" && r?.value === "__tests__");
    if (!ignoresTests) {
      releaseIssues.push(`${cfgRel}: packOptions.ignore must exclude folder "__tests__" to avoid WeChat upload failures`);
    }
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

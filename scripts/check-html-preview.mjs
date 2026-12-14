#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkWeaverUxStaticSource } from "../.agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ALLOWED_PREFIXES = ["design/", "docs/"];

function isPreviewHtml(rel) {
  const norm = rel.replace(/\\/g, "/");
  return ALLOWED_PREFIXES.some((p) => norm.startsWith(p)) && /\.(?:html|htm)$/i.test(norm);
}

function collectChangedHtmlFiles() {
  const out = execFileSync("git", ["status", "--porcelain=v1", "-uall"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const files = new Set();
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const status = line.slice(0, 2);
    if (status.includes("D")) continue;
    let rel = line.slice(3).trim();
    if (rel.includes(" -> ")) rel = rel.split(" -> ").pop().trim();
    if (rel.startsWith('"') && rel.endsWith('"')) {
      try {
        rel = JSON.parse(rel);
      } catch {
        rel = rel.slice(1, -1);
      }
    }
    if (isPreviewHtml(rel) && fs.existsSync(path.join(ROOT, rel))) {
      files.add(rel);
    }
  }
  return [...files].sort();
}

export function checkHtmlPreviewFile(absPath) {
  const rel = path.relative(ROOT, absPath).replace(/\\/g, "/");
  const src = fs.readFileSync(absPath, "utf8");
  const issues = [];

  if (!/<meta\b[^>]*name=["']viewport["'][^>]*viewport-fit=cover/i.test(src) &&
      !/<meta\b[^>]*viewport-fit=cover[^>]*name=["']viewport["']/i.test(src)) {
    issues.push(
      `${rel}: HTML_VIEWPORT_FIT_COVER — 缺少手机端安全区视口声明，请加入 <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />`
    );
  }

  const styleBlocks = [...src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)]
    .map((m) => m[1])
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, "");

  if (!/touch-action\s*:\s*manipulation/i.test(styleBlocks)) {
    issues.push(
      `${rel}: HTML_TOUCH_ACTION — 缺少 touch-action: manipulation，请在可点控件样式中声明以消除移动端双击缩放延迟`
    );
  }

  const hasPhoneShell = /\.(?:phone|device-frame)\b|#phoneRoot\b/.test(src);
  if (rel.startsWith("design/") && hasPhoneShell) {
    if (!/@media[^{]*max-width\s*:\s*460px/i.test(styleBlocks)) {
      issues.push(
        `${rel}: HTML_PHONE_SHELL_MOBILE_ADAPT — 含手机壳的 design/*.html 缺少 @media (max-width: 460px) 真机全屏去壳去评审栏适配`
      );
    }
  }

  if (/^design\/[^/]*weaver[^/]*\.html$/i.test(rel)) {
    for (const failure of checkWeaverUxStaticSource(src)) {
      issues.push(`${rel}: ${failure}`);
    }
  }

  return issues;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const args = process.argv.slice(2);
  const checkChanged = args.includes("--changed");
  const explicitTargets = args.filter((a) => !a.startsWith("--"));

  let targets = [];
  if (explicitTargets.length > 0) {
    targets = explicitTargets.map((t) => path.resolve(process.cwd(), t));
  } else if (checkChanged) {
    targets = collectChangedHtmlFiles().map((rel) => path.join(ROOT, rel));
  } else {
    console.error("Usage: node scripts/check-html-preview.mjs [--changed | <file.html> ...]");
    process.exit(2);
  }

  if (targets.length === 0) {
    console.log("[check-html-preview] OK — no changed HTML files under design/ or docs/.");
    process.exit(0);
  }

  const allIssues = [];
  for (const absPath of targets) {
    if (!fs.existsSync(absPath)) {
      allIssues.push(`${absPath}: FILE_NOT_FOUND`);
      continue;
    }
    allIssues.push(...checkHtmlPreviewFile(absPath));
  }

  if (allIssues.length > 0) {
    console.error("[check-html-preview] FAILED:");
    for (const issue of allIssues) console.error("  - " + issue);
    process.exit(1);
  }

  console.log(`[check-html-preview] OK — checked ${targets.length} HTML file(s).`);
}

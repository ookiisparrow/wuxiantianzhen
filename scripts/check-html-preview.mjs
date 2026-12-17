#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkWeaverUxStaticSource } from "../.agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs";
import { collectChangedRepoFiles, parseBaseFlag } from "./diff-base.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ALLOWED_PREFIXES = ["design/", "docs/"];

function isPreviewHtml(rel) {
  const norm = rel.replace(/\\/g, "/");
  return ALLOWED_PREFIXES.some((p) => norm.startsWith(p)) && /\.(?:html|htm)$/i.test(norm);
}

export function collectChangedHtmlFiles(rootDir = ROOT, opts = {}) {
  const changed = collectChangedRepoFiles(rootDir, {
    explicitBase: opts.explicitBase ?? null,
    env: opts.env ?? process.env,
    includeDeleted: false,
    pathspecs: ["design", "docs"],
  });
  const files = changed.files.filter((rel) => isPreviewHtml(rel) && fs.existsSync(path.join(rootDir, rel)));
  return {
    files,
    scope: changed.scope,
    base: changed.base,
    range: changed.range,
  };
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
  const explicitBase = parseBaseFlag(args, process.env);
  const explicitTargets = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--base") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) continue;
    explicitTargets.push(arg);
  }

  let targets = [];
  let scopeLabel = "explicit-files";
  if (explicitTargets.length > 0) {
    targets = explicitTargets.map((t) => path.resolve(process.cwd(), t));
  } else if (checkChanged) {
    const collected = collectChangedHtmlFiles(ROOT, { explicitBase, env: process.env });
    targets = collected.files.map((rel) => path.join(ROOT, rel));
    scopeLabel = collected.scope;
  } else {
    console.error("Usage: node scripts/check-html-preview.mjs [--changed [--base <ref>] | <file.html> ...]");
    process.exit(2);
  }

  if (targets.length === 0) {
    console.log(`[check-html-preview] OK — checked 0 HTML file(s) under design/ or docs/ (scope: ${scopeLabel}).`);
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
    console.error(`[check-html-preview] FAILED (checked ${targets.length} HTML file(s), scope: ${scopeLabel}):`);
    for (const issue of allIssues) console.error("  - " + issue);
    process.exit(1);
  }

  const relList = targets.map((abs) => path.relative(ROOT, abs).replace(/\\/g, "/")).join(", ");
  console.log(`[check-html-preview] OK — checked ${targets.length} HTML file(s) (scope: ${scopeLabel}): ${relList}`);
}

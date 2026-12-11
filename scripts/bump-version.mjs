#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG_PATH = path.join(ROOT, "package.json");
const CHANGELOG_PATH = path.join(ROOT, "CHANGELOG.md");

const TARGETS = [
  {
    rel: "packages/admin/src/f3b3Core.js",
    verRe: /export const APP_VERSION = "([^"]+)";/,
    dateRe: /export const APP_BUILD_DATE = "([^"]+)";/,
    replace: (src, ver, date) =>
      src
        .replace(/export const APP_VERSION = "[^"]+";/, `export const APP_VERSION = "${ver}";`)
        .replace(/export const APP_BUILD_DATE = "[^"]+";/, `export const APP_BUILD_DATE = "${date}";`),
  },
  {
    rel: "packages/mp-weaver/utils/format.ts",
    verRe: /export const APP_VERSION = "([^"]+)";/,
    dateRe: /export const APP_BUILD_DATE = "([^"]+)";/,
    replace: (src, ver, date) =>
      src
        .replace(/export const APP_VERSION = "[^"]+";/, `export const APP_VERSION = "${ver}";`)
        .replace(/export const APP_BUILD_DATE = "[^"]+";/, `export const APP_BUILD_DATE = "${date}";`),
  },
  {
    rel: "packages/mp-buyer/utils/version.ts",
    verRe: /export const APP_VERSION = "([^"]+)";/,
    dateRe: /export const APP_BUILD_DATE = "([^"]+)";/,
    replace: (src, ver, date) =>
      src
        .replace(/export const APP_VERSION = "[^"]+";/, `export const APP_VERSION = "${ver}";`)
        .replace(/export const APP_BUILD_DATE = "[^"]+";/, `export const APP_BUILD_DATE = "${date}";`),
  },
];

function todayCst() {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
}

function getGitShortHead() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "unknown";
  }
}

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || "").trim());
  if (!m) throw new Error(`Invalid semver: ${v}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function computeNextVersion(current, spec) {
  const [maj, min, pat] = parseSemver(current);
  if (spec === "patch") return `${maj}.${min}.${pat + 1}`;
  if (spec === "minor") return `${maj}.${min + 1}.0`;
  if (spec === "major") return `${maj + 1}.0.0`;
  parseSemver(spec);
  return spec;
}

function checkVersions() {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
  const expected = String(pkg.version || "").trim();
  parseSemver(expected);
  const mismatches = [];
  for (const t of TARGETS) {
    const abs = path.join(ROOT, t.rel);
    if (!fs.existsSync(abs)) {
      mismatches.push(`${t.rel}: file missing`);
      continue;
    }
    const src = fs.readFileSync(abs, "utf8");
    const m = t.verRe.exec(src);
    if (!m || m[1] !== expected) {
      mismatches.push(`${t.rel}: found "${m?.[1] ?? "missing"}", expected "${expected}"`);
    }
  }
  if (mismatches.length) {
    console.error(`[check:version] FAIL — version mismatch against package.json (${expected}):\n  - ${mismatches.join("\n  - ")}`);
    process.exit(1);
  }
  console.log(`[check:version] OK — all frontends synced at v${expected}.`);
}

function bumpVersion(argv) {
  const spec = argv.find((a) => !a.startsWith("--")) || "patch";
  const noteIdx = argv.indexOf("--note");
  const note = noteIdx >= 0 ? String(argv[noteIdx + 1] || "").trim() : "";
  const envIdx = argv.indexOf("--env");
  const envLabel = envIdx >= 0 ? String(argv[envIdx + 1] || "").trim() : "开发版 → 正式版";

  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
  const prev = String(pkg.version || "1.0.0").trim();
  const next = computeNextVersion(prev, spec);
  const date = todayCst();
  const head = getGitShortHead();

  pkg.version = next;
  fs.writeFileSync(PKG_PATH, JSON.stringify(pkg, null, 2) + "\n", "utf8");

  for (const t of TARGETS) {
    const abs = path.join(ROOT, t.rel);
    const src = fs.readFileSync(abs, "utf8");
    const updated = t.replace(src, next, date);
    if (!t.verRe.test(updated) || t.verRe.exec(updated)?.[1] !== next) {
      throw new Error(`Failed to sync APP_VERSION in ${t.rel}`);
    }
    fs.writeFileSync(abs, updated, "utf8");
  }

  const entry = [
    `## v${next} (${date})`,
    "",
    `- **范围**：${envLabel}（基线 \`${head}\`）`,
    `- **变更**：${note || "常规功能更新与回归验证"}`,
    "",
  ].join("\n");

  const header = "# 无限天真 · 版本更新记录（CHANGELOG）\n\n> 每次通过 `npm run release:bump -- <patch|minor|major> --note \"...\"` 同步前端版本号时自动追加。\n\n";
  if (fs.existsSync(CHANGELOG_PATH)) {
    const existing = fs.readFileSync(CHANGELOG_PATH, "utf8");
    const idx = existing.indexOf("\n## ");
    if (idx >= 0) {
      fs.writeFileSync(CHANGELOG_PATH, existing.slice(0, idx + 1) + entry + "\n" + existing.slice(idx + 1), "utf8");
    } else {
      fs.writeFileSync(CHANGELOG_PATH, existing.trimEnd() + "\n\n" + entry, "utf8");
    }
  } else {
    fs.writeFileSync(CHANGELOG_PATH, header + entry, "utf8");
  }

  console.log(JSON.stringify({ ok: true, previousVersion: prev, version: next, buildDate: date, gitHead: head, syncedFiles: TARGETS.map((t) => t.rel), changelog: "CHANGELOG.md" }, null, 2));
}

const args = process.argv.slice(2);
if (args.includes("--check")) {
  checkVersions();
} else {
  bumpVersion(args);
}

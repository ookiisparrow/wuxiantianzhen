#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADMIN_ROOT = path.join(ROOT, "packages/admin");
const OUT_DIR = path.join(ROOT, ".local-dev/admin-dist");
const ALLOWED_SRC_EXTS = new Set([".js", ".css", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".woff2", ".json"]);
const MAX_TOP_ENTRY_BYTES = 2048;
const DEFAULT_KEEP_RELEASES = 5;
const SAFE_RELEASE_ID_RE = /^[A-Za-z0-9._-]+$/;

function readPackageVersion(rootDir = ROOT) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const v = typeof pkg?.version === "string" ? pkg.version.trim() : "";
  if (!v) throw new Error("package.json 缺少有效 version 字段");
  return v;
}

function readContractEpoch(rootDir = ROOT) {
  const src = fs.readFileSync(path.join(rootDir, "packages/shared/src/contracts/metaContracts.ts"), "utf8");
  const m = /\bexport\s+const\s+CONTRACT_EPOCH\s*=\s*(\d+)/.exec(src);
  if (!m) throw new Error("无法从 metaContracts.ts 解析 CONTRACT_EPOCH");
  return Number(m[1]);
}

function readGitSha(rootDir = ROOT) {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha.toLowerCase();
  } catch {
  }
  return "0000000";
}

export function sanitizeReleaseId(raw) {
  const id = String(raw ?? "").trim();
  if (!id || !SAFE_RELEASE_ID_RE.test(id) || id === "." || id === ".." || id.includes("..")) {
    throw new Error(`非法 releaseId: "${raw}"`);
  }
  return id;
}

export function renderAdminTopEntryHtml(releaseMeta) {
  const releaseId = sanitizeReleaseId(releaseMeta.releaseId);
  const entryTarget = `./releases/${releaseId}/index.html`;
  const jsonTarget = JSON.stringify(entryTarget);
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<meta http-equiv="Cache-Control" content="no-cache, no-store, must-revalidate" />
<meta http-equiv="Pragma" content="no-cache" />
<meta http-equiv="Expires" content="0" />
<meta http-equiv="refresh" content="0;url=${entryTarget}" />
<title>无限天真</title>
<script>location.replace(${jsonTarget}+location.search+location.hash);</script>
</head>
<body>
<noscript><a href="${entryTarget}">进入运营总控台</a></noscript>
</body>
</html>
`;
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > MAX_TOP_ENTRY_BYTES) {
    throw new Error(`总控台顶层入口超过 2 KiB 上限（实际 ${bytes} B）`);
  }
  return html;
}

export function writeAdminReleasePointer(outDir, releaseMeta) {
  const releaseId = sanitizeReleaseId(releaseMeta.releaseId);
  const payload = {
    version: String(releaseMeta.version),
    gitSha: String(releaseMeta.gitSha),
    shortSha: String(releaseMeta.shortSha ?? String(releaseMeta.gitSha).slice(0, 7)),
    releaseId,
    contractEpoch: Number(releaseMeta.contractEpoch),
    entryPath: `./releases/${releaseId}/index.html`,
    builtAt: String(releaseMeta.builtAt ?? new Date().toISOString()),
  };
  const entryHtml = renderAdminTopEntryHtml(payload);
  fs.mkdirSync(outDir, { recursive: true });
  const indexDst = path.join(outDir, "index.html");
  const jsonDst = path.join(outDir, "release.json");
  fs.writeFileSync(indexDst, entryHtml, "utf8");
  fs.writeFileSync(jsonDst, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return {
    releaseMeta: payload,
    entryBytes: Buffer.byteLength(entryHtml, "utf8"),
    indexPath: indexDst,
    releaseJsonPath: jsonDst,
  };
}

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

function pruneOldAdminReleases(releasesDir, activeReleaseId, keepReleases) {
  if (!fs.existsSync(releasesDir)) return { kept: [], pruned: [] };
  const keep = Math.max(1, Number.isInteger(keepReleases) ? keepReleases : DEFAULT_KEEP_RELEASES);
  const dirs = fs.readdirSync(releasesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => ({ name: d.name, mtimeMs: fs.statSync(path.join(releasesDir, d.name)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const kept = new Set([activeReleaseId]);
  for (const d of dirs) {
    if (kept.size >= keep) break;
    kept.add(d.name);
  }
  const pruned = [];
  for (const d of dirs) {
    if (kept.has(d.name)) continue;
    fs.rmSync(path.join(releasesDir, d.name), { recursive: true, force: true });
    pruned.push(d.name);
  }
  return { kept: [...kept], pruned };
}

export function buildAdminDist(outDirOrOpts = OUT_DIR) {
  const opts = typeof outDirOrOpts === "string" ? { outDir: outDirOrOpts } : (outDirOrOpts ?? {});
  const rootDir = opts.rootDir ? path.resolve(opts.rootDir) : ROOT;
  const adminRoot = opts.adminRoot ? path.resolve(opts.adminRoot) : ADMIN_ROOT;
  const outDir = opts.outDir ? path.resolve(opts.outDir) : OUT_DIR;
  const version = opts.version ?? readPackageVersion(rootDir);
  const gitSha = String(opts.gitSha ?? readGitSha(rootDir)).toLowerCase();
  const shortSha = gitSha.slice(0, 7);
  const contractEpoch = opts.contractEpoch ?? readContractEpoch(rootDir);
  const releaseId = sanitizeReleaseId(opts.releaseId ?? `${version}-${shortSha}`);
  const keepReleases = opts.keepReleases ?? DEFAULT_KEEP_RELEASES;

  const releasesDir = path.join(outDir, "releases");
  const releaseDir = path.join(releasesDir, releaseId);
  fs.rmSync(releaseDir, { recursive: true, force: true });
  fs.mkdirSync(releaseDir, { recursive: true });
  fs.rmSync(path.join(outDir, "src"), { recursive: true, force: true });

  const indexSrc = path.join(adminRoot, "index.html");
  const indexDst = path.join(releaseDir, "index.html");
  fs.copyFileSync(indexSrc, indexDst);
  const stats = { files: 1, bytes: fs.statSync(indexDst).size };
  copySrcRecursive(path.join(adminRoot, "src"), path.join(releaseDir, "src"), stats);

  const builtAt = opts.builtAt ?? new Date().toISOString();
  const pointer = writeAdminReleasePointer(outDir, { version, gitSha, shortSha, releaseId, contractEpoch, builtAt });
  const { kept, pruned } = pruneOldAdminReleases(releasesDir, releaseId, keepReleases);

  return {
    ok: true,
    outDir,
    releaseId,
    releaseDir,
    version,
    gitSha,
    shortSha,
    contractEpoch,
    entryPath: pointer.releaseMeta.entryPath,
    entryBytes: pointer.entryBytes,
    keptReleases: kept,
    prunedReleases: pruned,
    files: stats.files,
    totalBytes: stats.bytes,
    totalKb: Number((stats.bytes / 1024).toFixed(2)),
  };
}

if (Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  console.log(JSON.stringify(buildAdminDist(), null, 2));
}

#!/usr/bin/env node
/**
 * Repo-wide LAN HTML Preview Server (design/** & docs/**).
 * Serves an auto-discovered mobile-friendly index at `/` (or `/preview`) and
 * safely serves static assets under `design/` and `docs/` over LAN so any
 * HTML prototype, diagram, or visual review page can be opened on a phone.
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_ROOTS = ["design", "docs"];
const ISSUE_NOTE_IDS = new Set([
  "issue-01",
  "issue-02",
  "issue-03",
  "issue-04",
  "issue-05",
  "issue-06",
  "issue-07",
  "issue-08",
  "issue-09",
]);
const ISSUE_STANCES = new Set(["", "adopt", "custom", "defer"]);

function getIssueNotesPath(repoRoot) {
  return path.join(repoRoot, "docs", "review", "issues-visual", "notes.json");
}

function readIssueNotes(repoRoot) {
  const filePath = getIssueNotesPath(repoRoot);
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeIssueNotesAtomic(repoRoot, notes) {
  const filePath = getIssueNotesPath(repoRoot);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(notes, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

const MIME_MAP = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const LAN_IP_CACHE_TTL_MS = 10_000;
let cachedLanIps = null;
let cachedLanIpsAt = 0;

export function collectLanIps() {
  const now = Date.now();
  if (cachedLanIps && now - cachedLanIpsAt < LAN_IP_CACHE_TTL_MS) {
    return cachedLanIps;
  }
  const ifaces = os.networkInterfaces();
  const wifi = [];
  const vpn = [];
  const other = [];
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== "IPv4" || info.internal) continue;
      const ip = info.address;
      if (ip.startsWith("192.168.") || ip.startsWith("10.")) {
        wifi.push(ip);
      } else if (ip.startsWith("100.")) {
        vpn.push(ip);
      } else {
        other.push(ip);
      }
    }
  }
  cachedLanIps = { primary: wifi[0] ?? vpn[0] ?? other[0] ?? null, wifi, vpn, other };
  cachedLanIpsAt = now;
  return cachedLanIps;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const titleCache = new Map();

function readTitleFromHtml(filePath, fallback, mtimeMs, size) {
  const cached = titleCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.title;
  }
  let title = fallback;
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(4096);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytes).toString("utf8");
    const m = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (m && m[1].trim()) {
      title = m[1].replace(/\s+/g, " ").trim();
    }
  } catch {
    // ignore read failure and fall back to filename
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  titleCache.set(filePath, { mtimeMs, size, title });
  return title;
}

function scanHtmlFiles(repoRoot) {
  const results = [];
  function walk(absDir, relPrefix) {
    if (!fs.existsSync(absDir)) return;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "archive") {
        continue;
      }
      const absPath = path.join(absDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(absPath, relPath);
      } else if (entry.isFile() && /\.html?$/i.test(entry.name)) {
        let st;
        try {
          st = fs.statSync(absPath);
        } catch {
          continue;
        }
        results.push({
          relPath,
          urlPath: "/" + relPath.split("/").map(encodeURIComponent).join("/"),
          root: relPath.split("/")[0],
          folder: path.posix.dirname(relPath),
          name: entry.name,
          title: readTitleFromHtml(absPath, entry.name, st.mtimeMs, st.size),
          mtimeMs: st.mtimeMs,
        });
      }
    }
  }
  for (const root of ALLOWED_ROOTS) {
    walk(path.join(repoRoot, root), root);
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

function formatCstTime(ms) {
  const d = new Date(ms + 8 * 3600 * 1000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function renderHtmlPreviewIndex(repoRoot, port) {
  const files = scanHtmlFiles(repoRoot);
  const ips = collectLanIps();
  const recent = files.slice(0, 6);
  const issuesVisual = files
    .filter((f) => f.relPath.startsWith("docs/review/issues-visual/"))
    .sort((a, b) => a.name.localeCompare(b.name));
  const designFiles = files.filter((f) => f.root === "design");
  const otherDocs = files.filter(
    (f) => f.root === "docs" && !f.relPath.startsWith("docs/review/issues-visual/"),
  );

  const renderList = (items) =>
    items
      .map(
        (item) => `
      <a class="item" href="${item.urlPath}">
        <div class="item-main">
          <div class="item-title">${escapeHtml(item.title)}</div>
          <div class="item-meta">${escapeHtml(item.relPath)} · ${formatCstTime(item.mtimeMs)}</div>
        </div>
        <span class="item-arrow" aria-hidden="true">›</span>
      </a>`,
      )
      .join("");

  const lanBadges = [
    ...ips.wifi.map((ip) => `<span>Wi-Fi: <b>http://${ip}:${port}/</b></span>`),
    ...ips.vpn.map((ip) => `<span>Tailscale: <b>http://${ip}:${port}/</b></span>`),
  ].join("");

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>无限天真 · 全仓 HTML 手机预览台</title>
  <style>
    :root {
      --bg: #F5F6F8;
      --card: #FFFFFF;
      --brand: #293B63;
      --brand-soft: #F0F3F9;
      --ink: rgba(17, 24, 39, 0.92);
      --ink-mid: rgba(17, 24, 39, 0.62);
      --line: rgba(17, 24, 39, 0.09);
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0; padding: 0;
      background: var(--bg); color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      line-height: 1.5; -webkit-text-size-adjust: 100%;
    }
    .wrap {
      max-width: 760px; margin: 0 auto;
      padding: calc(16px + env(safe-area-inset-top, 0px)) 14px calc(40px + env(safe-area-inset-bottom, 0px));
    }
    .hero {
      background: var(--brand); color: #fff;
      border-radius: 18px; padding: 18px 18px 16px;
      margin-bottom: 16px;
    }
    .hero h1 { margin: 0 0 6px; font-size: 21px; font-weight: 600; }
    .hero p { margin: 0; font-size: 14px; color: rgba(255,255,255,0.82); }
    .lan-row {
      display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px;
      font-size: 13px;
    }
    .lan-row span {
      background: rgba(255,255,255,0.14); padding: 4px 10px; border-radius: 999px;
      word-break: break-all;
    }
    .search-box {
      width: 100%; min-height: 44px; padding: 10px 14px;
      font-size: 16px; border-radius: 12px; border: 1px solid var(--line);
      background: var(--card); color: var(--ink); margin-bottom: 16px;
    }
    .group { margin-bottom: 18px; }
    .group-title {
      font-size: 14px; font-weight: 600; color: var(--ink-mid);
      margin: 0 0 8px 4px; display: flex; justify-content: space-between;
    }
    .card {
      background: var(--card); border-radius: 16px;
      border: 1px solid var(--line); overflow: hidden;
    }
    .item {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 13px 14px; min-height: 54px; text-decoration: none; color: inherit;
      border-bottom: 1px solid var(--line); touch-action: manipulation;
    }
    .item:last-child { border-bottom: none; }
    .item:active { background: var(--brand-soft); }
    .item-main { min-width: 0; flex: 1; }
    .item-title {
      font-size: 16px; font-weight: 500; color: var(--ink);
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .item-meta {
      font-size: 12px; color: var(--ink-mid); margin-top: 2px;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .item-arrow { font-size: 20px; color: var(--ink-mid); flex-shrink: 0; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <main class="wrap">
    <section class="hero">
      <h1>无限天真 · HTML 手机预览台</h1>
      <p>自动收录仓库内 design/ 与 docs/ 全部 HTML 文件（共 ${files.length} 页），新建或改动后下拉刷新即出现在最前。</p>
      <div class="lan-row">${lanBadges || `<span>本机: <b>http://127.0.0.1:${port}/</b></span>`}</div>
    </section>

    <input id="filterInput" class="search-box" type="search" placeholder="按标题或路径快速筛选 HTML..." />

    <section class="group" data-group>
      <div class="group-title"><span>最近更新</span><span>${recent.length} 页</span></div>
      <div class="card">${renderList(recent)}</div>
    </section>

    ${
      issuesVisual.length
        ? `<section class="group" data-group>
      <div class="group-title"><span>问题绘本图解（docs/review/issues-visual）</span><span>${issuesVisual.length} 页</span></div>
      <div class="card">${renderList(issuesVisual)}</div>
    </section>`
        : ""
    }

    <section class="group" data-group>
      <div class="group-title"><span>界面交互原型（design/）</span><span>${designFiles.length} 页</span></div>
      <div class="card">${renderList(designFiles)}</div>
    </section>

    ${
      otherDocs.length
        ? `<section class="group" data-group>
      <div class="group-title"><span>复盘问卷与状态机图（docs/）</span><span>${otherDocs.length} 页</span></div>
      <div class="card">${renderList(otherDocs)}</div>
    </section>`
        : ""
    }
  </main>
  <script>
    const input = document.getElementById("filterInput");
    const indexedGroups = Array.from(document.querySelectorAll("[data-group]")).map((group) => ({
      group,
      items: Array.from(group.querySelectorAll(".item")).map((el) => ({
        el,
        text: (el.textContent || "").toLowerCase(),
      })),
    }));
    input.addEventListener("input", () => {
      const q = input.value.trim().toLowerCase();
      for (const { group, items } of indexedGroups) {
        let visible = 0;
        for (const item of items) {
          const hit = !q || item.text.includes(q);
          item.el.classList.toggle("hidden", !hit);
          if (hit) visible += 1;
        }
        group.classList.toggle("hidden", visible === 0);
      }
    });
  </script>
</body>
</html>`;
}

/**
 * Resolve a URL pathname strictly inside `design/` or `docs/` (including symlink containment).
 * Returns `{ filePath, stat }` or null if outside allowed roots or missing.
 */
function resolveSafePreviewAsset(repoRoot, rawPathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const cleanRel = decoded.replace(/^\/+/, "");
  const topSeg = cleanRel.split("/")[0];
  if (!ALLOWED_ROOTS.includes(topSeg)) return null;

  const rootAbs = path.resolve(repoRoot, topSeg);
  let targetAbs = path.resolve(repoRoot, cleanRel);
  if (targetAbs !== rootAbs && !targetAbs.startsWith(rootAbs + path.sep)) {
    return null;
  }
  if (!fs.existsSync(targetAbs)) {
    // Only try `.html` fallback for paths strictly inside `rootAbs` (never `/design` -> `design.html`)
    if (targetAbs !== rootAbs && !path.extname(targetAbs) && fs.existsSync(`${targetAbs}.html`)) {
      targetAbs = `${targetAbs}.html`;
    } else {
      return null;
    }
  }
  if (targetAbs !== rootAbs && !targetAbs.startsWith(rootAbs + path.sep)) {
    return null;
  }
  let realRoot;
  let realTarget;
  let st;
  try {
    realRoot = fs.realpathSync(rootAbs);
    realTarget = fs.realpathSync(targetAbs);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      return null;
    }
    st = fs.statSync(realTarget);
    if (st.isDirectory()) {
      const idx = path.join(realTarget, "index.html");
      if (!fs.existsSync(idx)) return null;
      const realIdx = fs.realpathSync(idx);
      if (!realIdx.startsWith(realRoot + path.sep)) return null;
      const idxStat = fs.statSync(realIdx);
      if (!idxStat.isFile()) return null;
      return { filePath: realIdx, stat: idxStat };
    }
    if (!st.isFile()) return null;
    return { filePath: realTarget, stat: st };
  } catch {
    return null;
  }
}

/**
 * Shared HTTP handler used by both `scripts/preview-html.mjs` and `scripts/dev-server.ts`.
 * Returns true if the request was handled.
 */
export function handleHtmlPreviewRequest(req, res, { repoRoot, port, indexPaths = ["/", "/preview"] }) {
  let url;
  try {
    url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return true;
  }
  const pathname = url.pathname;

  if (pathname === "/api/issues-notes") {
    if (req.method === "GET") {
      const notes = readIssueNotes(repoRoot);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ ok: true, notes }));
      return true;
    }
    if (req.method === "POST") {
      const chunks = [];
      let totalBytes = 0;
      let tooLarge = false;
      let ended = false;
      req.on("data", (chunk) => {
        if (tooLarge || ended) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > 65536) {
          tooLarge = true;
          chunks.length = 0;
          if (!res.headersSent) {
            res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, error: "Payload too large" }));
          }
          req.resume();
          return;
        }
        chunks.push(buf);
      });
      req.on("error", () => {
        ended = true;
        if (!res.headersSent) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "Request stream error" }));
        }
      });
      req.on("end", () => {
        ended = true;
        if (tooLarge || res.headersSent) return;
        try {
          const body = Buffer.concat(chunks).toString("utf8");
          const payload = JSON.parse(body || "{}");
          const issueId = String(payload.issueId ?? "");
          if (!ISSUE_NOTE_IDS.has(issueId)) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, error: "Invalid issueId" }));
            return;
          }
          const stance = ISSUE_STANCES.has(String(payload.stance ?? "")) ? String(payload.stance ?? "") : "";
          const text = String(payload.text ?? "").slice(0, 10000);
          const notes = readIssueNotes(repoRoot);
          if (!text.trim() && !stance) {
            delete notes[issueId];
          } else {
            notes[issueId] = {
              stance,
              text,
              updatedAt: Date.now(),
            };
          }
          writeIssueNotesAtomic(repoRoot, notes);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ ok: true, notes }));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "Invalid JSON" }));
        }
      });
      return true;
    }
    res.writeHead(405, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Method Not Allowed" }));
    return true;
  }

  if (req.method !== "GET" && req.method !== "HEAD") return false;

  if (pathname === "/issues" || pathname === "/issues/") {
    res.writeHead(302, { Location: "/docs/review/issues-visual/index.html" });
    res.end();
    return true;
  }

  if (indexPaths.includes(pathname)) {
    const html = renderHtmlPreviewIndex(repoRoot, port);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(html, "utf8")),
      "Cache-Control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : html);
    return true;
  }

  const asset = resolveSafePreviewAsset(repoRoot, pathname);
  if (asset) {
    const { filePath, stat } = asset;
    const ext = path.extname(filePath).toLowerCase();
    const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" });
      res.end();
      return true;
    }
    res.writeHead(200, {
      "Content-Type": MIME_MAP[ext] ?? "application/octet-stream",
      "Content-Length": String(stat.size),
      ETag: etag,
      "Cache-Control": "no-cache",
    });
    if (req.method === "HEAD") {
      res.end();
    } else {
      const stream = fs.createReadStream(filePath);
      stream.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("File Read Error");
        } else {
          res.destroy(err);
        }
      });
      stream.pipe(res);
    }
    return true;
  }
  return false;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let port = Number(process.env.WXTZ_PREVIEW_PORT ?? 3890);
  let host = process.env.WXTZ_PREVIEW_HOST ?? "0.0.0.0";
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === "--port" && process.argv[i + 1]) port = Number(process.argv[++i]);
    if (process.argv[i] === "--host" && process.argv[i + 1]) host = process.argv[++i];
  }

  const server = http.createServer((req, res) => {
    if (handleHtmlPreviewRequest(req, res, { repoRoot, port, indexPaths: ["/", "/preview"] })) {
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  });

  server.on("error", (err) => {
    if (err && err.code === "EADDRINUSE") {
      console.error(`[preview:html] 端口 ${port} 已被占用。查看占用进程：lsof -nP -iTCP:${port} -sTCP:LISTEN`);
    } else {
      console.error("[preview:html] 启动失败：", err);
    }
    process.exit(1);
  });

  server.listen(port, host, () => {
    const ips = collectLanIps();
    console.log(`[preview:html] Listening on http://${host}:${port}`);
    console.log(`[preview:html] Local:     http://127.0.0.1:${port}/`);
    for (const ip of ips.wifi) {
      console.log(`[preview:html] Wi-Fi LAN: http://${ip}:${port}/`);
    }
    for (const ip of ips.vpn) {
      console.log(`[preview:html] Tailscale: http://${ip}:${port}/`);
    }
  });
}

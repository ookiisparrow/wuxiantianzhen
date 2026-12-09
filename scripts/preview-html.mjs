#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_ROOTS = ["design", "docs"];
const ISSUE_NOTE_IDS = new Set(Array.from({ length: 9 }, (_, i) => `issue-0${i + 1}`));
const ISSUE_STANCES = new Set(["", "adopt", "custom", "defer"]);

export const MIME_MAP = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".ico": "image/x-icon", ".woff2": "font/woff2",
};

const LAN_IP_CACHE_TTL_MS = 10_000;
let cachedLanIps = null;
let cachedLanIpsAt = 0;
let atomicWriteSeq = 0;

export function collectLanIps() {
  const now = Date.now();
  if (cachedLanIps && now - cachedLanIpsAt < LAN_IP_CACHE_TTL_MS) return cachedLanIps;
  const wifi = [], vpn = [], other = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const info of entries ?? []) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (info.address.startsWith("192.168.") || info.address.startsWith("10.")) wifi.push(info.address);
      else if (info.address.startsWith("100.")) vpn.push(info.address);
      else other.push(info.address);
    }
  }
  cachedLanIps = { primary: wifi[0] ?? vpn[0] ?? other[0] ?? null, wifi, vpn, other };
  cachedLanIpsAt = now;
  return cachedLanIps;
}

export function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function writeFileAtomic(filePath, content, opts = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++atomicWriteSeq}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", ...(opts.mode !== undefined ? { mode: opts.mode } : {}) });
    fs.renameSync(tmpPath, filePath);
    if (opts.mode !== undefined) {
      try { fs.chmodSync(filePath, opts.mode); } catch { }
    }
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { }
    throw err;
  }
}

/** Buffers an HTTP body as UTF-8; rejects with `.status = 413` if `maxBytes` is exceeded. */
export function readRequestBody(req, maxBytes = 65_536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        reject(Object.assign(new Error("Payload too large"), { status: 413, code: "PAYLOAD_TOO_LARGE" }));
        req.resume();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

const isInsideDir = (target, root) => target === root || target.startsWith(root + path.sep);

/** Resolves `relPath` strictly inside `rootDir` (including symlink containment). */
export function resolveSafeFile(rootDir, relPath, { htmlFallback = false, indexFallback = false } = {}) {
  if (!relPath || relPath.includes("\0")) return null;
  const rootAbs = path.resolve(rootDir);
  let targetAbs = path.resolve(rootAbs, relPath);
  if (!isInsideDir(targetAbs, rootAbs)) return null;
  if (!fs.existsSync(targetAbs)) {
    if (htmlFallback && targetAbs !== rootAbs && !path.extname(targetAbs) && fs.existsSync(`${targetAbs}.html`)) {
      targetAbs = `${targetAbs}.html`;
    } else {
      return null;
    }
  }
  if (!isInsideDir(targetAbs, rootAbs)) return null;
  try {
    const realRoot = fs.realpathSync(rootAbs);
    const realTarget = fs.realpathSync(targetAbs);
    if (!isInsideDir(realTarget, realRoot)) return null;
    const st = fs.statSync(realTarget);
    if (st.isDirectory()) {
      if (!indexFallback) return null;
      const idx = path.join(realTarget, "index.html");
      if (!fs.existsSync(idx)) return null;
      const realIdx = fs.realpathSync(idx);
      if (!realIdx.startsWith(realRoot + path.sep)) return null;
      const idxStat = fs.statSync(realIdx);
      return idxStat.isFile() ? { filePath: realIdx, stat: idxStat } : null;
    }
    return st.isFile() ? { filePath: realTarget, stat: st } : null;
  } catch {
    return null;
  }
}

/** Streams a static file with weak ETag, 304 Not Modified, and HEAD support. */
export function sendStaticFile(req, res, filePath, precomputedStat) {
  let stat = precomputedStat;
  if (!stat) {
    try {
      stat = fs.statSync(filePath);
      if (!stat.isFile()) return false;
    } catch {
      return false;
    }
  }
  const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" });
    res.end();
    return true;
  }
  res.writeHead(200, {
    "Content-Type": MIME_MAP[path.extname(filePath).toLowerCase()] ?? "application/octet-stream",
    "Content-Length": String(stat.size),
    ETag: etag,
    "Cache-Control": "no-cache",
  });
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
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
  return true;
}

const getIssueNotesPath = (repoRoot) => path.join(repoRoot, "docs", "review", "issues-visual", "notes.json");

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

const titleCache = new Map();

function readTitleFromHtml(filePath, fallback, mtimeMs, size) {
  const cached = titleCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.title;
  let title = fallback;
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(4096);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    const m = buf.subarray(0, bytes).toString("utf8").match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (m?.[1]?.trim()) title = m[1].replace(/\s+/g, " ").trim();
  } catch { } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { }
    }
  }
  titleCache.set(filePath, { mtimeMs, size, title });
  return title;
}

function scanHtmlFiles(repoRoot) {
  const results = [];
  const walk = (absDir, relPrefix) => {
    if (!fs.existsSync(absDir)) return;
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "archive") continue;
      const absPath = path.join(absDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(absPath, relPath);
      else if (entry.isFile() && /\.html?$/i.test(entry.name)) {
        try {
          const st = fs.statSync(absPath);
          results.push({
            relPath,
            urlPath: "/" + relPath.split("/").map(encodeURIComponent).join("/"),
            root: relPath.split("/")[0],
            name: entry.name,
            title: readTitleFromHtml(absPath, entry.name, st.mtimeMs, st.size),
            mtimeMs: st.mtimeMs,
          });
        } catch { }
      }
    }
  };
  for (const root of ALLOWED_ROOTS) walk(path.join(repoRoot, root), root);
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function formatCstTime(ms) {
  const d = new Date(ms + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

export function renderHtmlPreviewIndex(repoRoot, port) {
  const files = scanHtmlFiles(repoRoot);
  const ips = collectLanIps();
  const recent = files.slice(0, 6);
  const issuesVisual = files
    .filter((f) => f.relPath.startsWith("docs/review/issues-visual/"))
    .sort((a, b) => a.name.localeCompare(b.name));
  const designFiles = files.filter((f) => f.root === "design");
  const otherDocs = files.filter((f) => f.root === "docs" && !f.relPath.startsWith("docs/review/issues-visual/"));

  const renderGroup = (title, items) =>
    items.length
      ? `<section class="group" data-group>
      <div class="group-title"><span>${title}</span><span>${items.length} 页</span></div>
      <div class="card">${items
        .map(
          (i) => `<a class="item" href="${i.urlPath}"><div class="item-main"><div class="item-title">${escapeHtml(i.title)}</div><div class="item-meta">${escapeHtml(i.relPath)} · ${formatCstTime(i.mtimeMs)}</div></div><span class="item-arrow" aria-hidden="true">›</span></a>`,
        )
        .join("")}</div>
    </section>`
      : "";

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
    :root { --bg: #F5F6F8; --card: #FFFFFF; --brand: #293B63; --brand-soft: #F0F3F9; --ink: rgba(17,24,39,0.92); --ink-mid: rgba(17,24,39,0.62); --line: rgba(17,24,39,0.09); }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body { margin: 0; padding: 0; background: var(--bg); color: var(--ink); font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; line-height: 1.5; -webkit-text-size-adjust: 100%; }
    .wrap { max-width: 760px; margin: 0 auto; padding: calc(16px + env(safe-area-inset-top, 0px)) 14px calc(40px + env(safe-area-inset-bottom, 0px)); }
    .hero { background: var(--brand); color: #fff; border-radius: 18px; padding: 18px 18px 16px; margin-bottom: 16px; }
    .hero h1 { margin: 0 0 6px; font-size: 21px; font-weight: 600; }
    .hero p { margin: 0; font-size: 14px; color: rgba(255,255,255,0.82); }
    .lan-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; font-size: 13px; }
    .lan-row span { background: rgba(255,255,255,0.14); padding: 4px 10px; border-radius: 999px; word-break: break-all; }
    .search-box { width: 100%; min-height: 44px; padding: 10px 14px; font-size: 16px; border-radius: 12px; border: 1px solid var(--line); background: var(--card); color: var(--ink); margin-bottom: 16px; }
    .group { margin-bottom: 18px; }
    .group-title { font-size: 14px; font-weight: 600; color: var(--ink-mid); margin: 0 0 8px 4px; display: flex; justify-content: space-between; }
    .card { background: var(--card); border-radius: 16px; border: 1px solid var(--line); overflow: hidden; }
    .item { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 13px 14px; min-height: 54px; text-decoration: none; color: inherit; border-bottom: 1px solid var(--line); touch-action: manipulation; }
    .item:last-child { border-bottom: none; }
    .item:active { background: var(--brand-soft); }
    .item-main { min-width: 0; flex: 1; }
    .item-title { font-size: 16px; font-weight: 500; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .item-meta { font-size: 12px; color: var(--ink-mid); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
    ${renderGroup("最近更新", recent)}
    ${renderGroup("问题绘本图解（docs/review/issues-visual）", issuesVisual)}
    ${renderGroup("界面交互原型（design/）", designFiles)}
    ${renderGroup("复盘问卷与状态机图（docs/）", otherDocs)}
  </main>
  <script>
    const input = document.getElementById("filterInput");
    const groups = Array.from(document.querySelectorAll("[data-group]")).map((group) => ({
      group,
      items: Array.from(group.querySelectorAll(".item")).map((el) => ({ el, text: (el.textContent || "").toLowerCase() })),
    }));
    input.addEventListener("input", () => {
      const q = input.value.trim().toLowerCase();
      for (const { group, items } of groups) {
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

function sendPreviewJson(res, status, body, noStore = false) {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...(noStore ? { "Cache-Control": "no-store" } : {}) });
  res.end(JSON.stringify(body));
}

function resolveSafePreviewAsset(repoRoot, rawPathname) {
  let decoded;
  try { decoded = decodeURIComponent(rawPathname); } catch { return null; }
  const cleanRel = decoded.replace(/^\/+/, "");
  const topSeg = cleanRel.split("/")[0];
  if (!ALLOWED_ROOTS.includes(topSeg)) return null;
  const subRel = cleanRel.slice(topSeg.length).replace(/^\/+/, "");
  return resolveSafeFile(path.join(repoRoot, topSeg), subRel || ".", { htmlFallback: true, indexFallback: true });
}

/** Shared HTTP handler for `preview-html.mjs` and `dev-server.ts`. Returns `true` if handled. */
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
      sendPreviewJson(res, 200, { ok: true, notes: readIssueNotes(repoRoot) }, true);
      return true;
    }
    if (req.method === "POST") {
      const remoteAddr = req.socket?.remoteAddress ?? "";
      const isLoopback = !remoteAddr || remoteAddr === "127.0.0.1" || remoteAddr === "::1" || remoteAddr === "::ffff:127.0.0.1";
      if (!isLoopback) {
        sendPreviewJson(res, 403, { ok: false, error: "Notes write endpoint is restricted to loopback" });
        return true;
      }
      const rawCt = Array.isArray(req.headers["content-type"]) ? req.headers["content-type"][0] : req.headers["content-type"];
      const mediaType = typeof rawCt === "string" ? rawCt.split(";", 1)[0]?.trim().toLowerCase() : "";
      if (mediaType !== "application/json") {
        sendPreviewJson(res, 415, { ok: false, error: "POST /api/issues-notes requires Content-Type: application/json" });
        return true;
      }
      const originHdr = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
      if (originHdr && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(originHdr)) {
        sendPreviewJson(res, 403, { ok: false, error: "Cross-origin write rejected" });
        return true;
      }
      const fetchSite = typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"].trim().toLowerCase() : "";
      if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
        sendPreviewJson(res, 403, { ok: false, error: "Cross-site write rejected" });
        return true;
      }
      readRequestBody(req, 65_536)
        .then((body) => {
          let payload;
          try { payload = JSON.parse(body || "{}"); } catch {
            return sendPreviewJson(res, 400, { ok: false, error: "Invalid JSON" });
          }
          const issueId = String(payload.issueId ?? "");
          if (!ISSUE_NOTE_IDS.has(issueId)) return sendPreviewJson(res, 400, { ok: false, error: "Invalid issueId" });
          const stance = ISSUE_STANCES.has(String(payload.stance ?? "")) ? String(payload.stance ?? "") : "";
          const text = String(payload.text ?? "").slice(0, 10_000);
          const notes = readIssueNotes(repoRoot);
          if (!text.trim() && !stance) delete notes[issueId];
          else notes[issueId] = { stance, text, updatedAt: Date.now() };
          writeFileAtomic(getIssueNotesPath(repoRoot), JSON.stringify(notes, null, 2) + "\n");
          sendPreviewJson(res, 200, { ok: true, notes }, true);
        })
        .catch((err) => {
          sendPreviewJson(res, err?.status === 413 ? 413 : 400, {
            ok: false,
            error: err?.status === 413 ? "Payload too large" : "Request stream error",
          });
        });
      return true;
    }
    sendPreviewJson(res, 405, { ok: false, error: "Method Not Allowed" });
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
  return asset ? sendStaticFile(req, res, asset.filePath, asset.stat) : false;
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
    if (handleHtmlPreviewRequest(req, res, { repoRoot, port, indexPaths: ["/", "/preview"] })) return;
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  });

  server.on("error", (err) => {
    if (err?.code === "EADDRINUSE") {
      console.error(`[preview:html] 端口 ${port} 已被占用。查看占用进程：lsof -nP -iTCP:${port} -sTCP:LISTEN`);
    } else {
      console.error("[preview:html] 启动失败：", err);
    }
    process.exit(1);
  });

  server.listen(port, host, () => {
    const ips = collectLanIps();
    console.log(`[preview:html] Listening on http://${host}:${port}\n[preview:html] Local:     http://127.0.0.1:${port}/`);
    for (const ip of ips.wifi) console.log(`[preview:html] Wi-Fi LAN: http://${ip}:${port}/`);
    for (const ip of ips.vpn) console.log(`[preview:html] Tailscale: http://${ip}:${port}/`);
  });
}

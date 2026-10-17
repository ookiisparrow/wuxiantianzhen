#!/usr/bin/env python3
"""设计工作台的本地服务：静态文件、画布隔离注入、版本列表、HTML 上传和 /api/handoff 交接接口。"""
import json
import os
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

ROOT = os.path.dirname(os.path.abspath(__file__))
HANDOFF_JSON = os.path.join(ROOT, "handoff.json")
HANDOFF_MD = os.path.join(ROOT, "handoff.md")
PRESET_LABELS = {"warm": "暖纸", "moss": "苔绿", "slate": "灰蓝"}
PROTECTED_HTML = {"workbench.html", "prototype.html"}


GUARD = """<script>
(function () {
  var params = new URLSearchParams(location.search);
  var id = params.get("wb");
  if (!id) return;
  var prefix = "wb-canvas:" + id + ":";
  var proto = Storage.prototype;
  if (!proto.__wbOrig) {
    proto.__wbOrig = { get: proto.getItem, set: proto.setItem, remove: proto.removeItem };
  }
  var orig = proto.__wbOrig;
  function isLocal(s) { return s === window.localStorage; }
  function key(s, k) { return isLocal(s) && typeof k === "string" ? prefix + k : k; }
  proto.getItem = function (k) { return orig.get.call(this, key(this, k)); };
  proto.setItem = function (k, v) { return orig.set.call(this, key(this, k), v); };
  proto.removeItem = function (k) { return orig.remove.call(this, key(this, k)); };
  var seed = params.get("seed");
  if (seed) {
    try {
      var bin = atob(seed);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      var state = JSON.parse(new TextDecoder().decode(bytes));
      window.localStorage.setItem("gouzhi-apply-v1", JSON.stringify({ type: "object", data: state }));
    } catch (e) {}
  }
})();
</script>
"""


def inject_guard(html):
    if "wb-canvas:" in html:
        return html
    marker = '<script type="module">'
    if marker not in html:
        return html
    return html.replace(marker, GUARD + marker, 1)


def render_md(data):
    comments = data.get("comments") or []
    tokens = data.get("tokens") or {}
    canvases = data.get("canvases") or []
    canvas_names = {canvas.get("id"): canvas.get("name", "") for canvas in canvases}
    screens = []
    for comment in comments:
        screen = comment.get("screen")
        if screen and screen not in screens:
            screens.append(screen)
    screen_label = "、".join(screens) if screens else data.get("screen", "")
    lines = [
        "# 设计工作台 · 交接",
        "",
        f"- 发送时间：{time.strftime('%Y-%m-%d %H:%M', time.localtime(data.get('sentAt', 0) / 1000))}",
        f"- 轮次：第 {data.get('round', 1)} 轮",
        f"- 本轮重点：{data.get('focus') or '未填写'}",
        f"- 涉及屏幕：{screen_label}",
        f"- 画布：{len(canvases)} 个，当前 {data.get('canvasName', '') or '未命名'}",
        f"- 当前停留在：{data.get('screen', '')} `{data.get('route', '')}`",
        f"- 设备宽度：{data.get('device', '')}px",
        f"- 设计 token：主色 {tokens.get('brand', '')} · 纸色 {tokens.get('paper', '')} · 墨色 {tokens.get('ink', '')} · 卡片 {tokens.get('card', '')}",
        f"- 评论：{len(comments)} 条",
        "",
    ]
    if canvases:
        lines.append("## 画布")
        lines.append("")
        for canvas in canvases:
            name = canvas.get("name") or "未命名画布"
            preset = canvas.get("preset") or ""
            preset_label = PRESET_LABELS.get(preset, preset or "自定义")
            lines.append(
                f"- **{name}** `{canvas.get('src', '')}` · `{canvas.get('route', '')}` · "
                f"{canvas.get('device', '')}px · {preset_label}"
            )
            note = (canvas.get("note") or "").strip()
            if note:
                lines.append(f"  {note}")
        lines.append("")

    groups = {}
    for comment in comments:
        canvas_name = canvas_names.get(comment.get("canvasId")) or comment.get("canvasName") or ""
        screen = comment.get("screen") or "未命名屏幕"
        key = f"{canvas_name} · {screen}" if canvas_name else screen
        groups.setdefault(key, []).append(comment)
    for screen, items in groups.items():
        lines.append(f"## {screen}")
        lines.append("")
        for comment in items:
            rect = comment.get("rect") or {}
            size = ""
            if rect.get("w"):
                size = f" ({round(rect.get('w', 0))}×{round(rect.get('h', 0))})"
            route = comment.get("route", "")
            lines.append(f"- **「{comment.get('target', '')}」**{size} `{route}`")
            lines.append(f"  {comment.get('note', '')}")
        lines.append("")
    return "\n".join(lines)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def do_GET(self):
        if self.path.split("?")[0] == "/api/versions":
            files = []
            for name in sorted(os.listdir(ROOT)):
                if not name.endswith(".html") or name == "workbench.html" or name.startswith("."):
                    continue
                path = os.path.join(ROOT, name)
                files.append({
                    "file": name,
                    "label": "当前原型" if name == "prototype.html" else name[:-5],
                    "mtime": int(os.path.getmtime(path)),
                })
            files.sort(key=lambda item: (item["file"] != "prototype.html", item["file"]))
            body = json.dumps({"files": files}, ensure_ascii=False, indent=2).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        parsed = urlparse(self.path)
        if parsed.path.endswith(".html") and parse_qs(parsed.query).get("wb"):
            rel = parsed.path.lstrip("/")
            file_path = os.path.realpath(os.path.join(ROOT, rel))
            if file_path.startswith(os.path.realpath(ROOT) + os.sep) and os.path.isfile(file_path):
                with open(file_path, encoding="utf-8") as handle:
                    body = inject_guard(handle.read()).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
        if self.path.split("?")[0] == "/api/handoff":
            if os.path.exists(HANDOFF_JSON):
                with open(HANDOFF_JSON, encoding="utf-8") as handle:
                    body = handle.read().encode("utf-8")
            else:
                body = b"{}"
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        path = self.path.split("?")[0]
        length = int(self.headers.get("Content-Length") or 0)
        if path == "/api/html":
            if length > 25_000_000:
                self.send_json(413, {"ok": False, "error": "too_large"})
                return
            try:
                data = json.loads(self.rfile.read(length) or b"{}")
            except json.JSONDecodeError:
                self.send_json(400, {"ok": False, "error": "invalid_json"})
                return
            name = str(data.get("name") or "").strip()
            content = data.get("content")
            if not name or "/" in name or "\\" in name or any(ch in name for ch in "#%&?") or not name.lower().endswith(".html"):
                self.send_json(400, {"ok": False, "error": "bad_name"})
                return
            if name in PROTECTED_HTML:
                self.send_json(400, {"ok": False, "error": "protected"})
                return
            if not isinstance(content, str):
                self.send_json(400, {"ok": False, "error": "no_content"})
                return
            if len(content.encode("utf-8")) > 20_000_000:
                self.send_json(413, {"ok": False, "error": "too_large"})
                return
            target = os.path.realpath(os.path.join(ROOT, name))
            if not target.startswith(os.path.realpath(ROOT) + os.sep):
                self.send_json(400, {"ok": False, "error": "bad_path"})
                return
            if os.path.exists(target) and not data.get("overwrite"):
                self.send_json(409, {"ok": False, "error": "exists"})
                return
            with open(target, "w", encoding="utf-8") as handle:
                handle.write(content)
            self.send_json(200, {"ok": True, "file": name})
            return
        if path != "/api/handoff":
            self.send_error(404)
            return
        try:
            data = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            self.send_error(400, "Invalid JSON")
            return
        data["receivedAt"] = int(time.time() * 1000)
        with open(HANDOFF_JSON, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
        with open(HANDOFF_MD, "w", encoding="utf-8") as handle:
            handle.write(render_md(data))
        body = json.dumps({"ok": True, "count": len(data.get("comments") or [])}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "43182"))
    print(f"设计工作台：http://127.0.0.1:{port}/workbench.html")
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()

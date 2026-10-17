#!/usr/bin/env python3
"""设计工作台的本地服务：静态文件 + /api/handoff 交接接口。"""
import json
import os
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
HANDOFF_JSON = os.path.join(ROOT, "handoff.json")
HANDOFF_MD = os.path.join(ROOT, "handoff.md")


def render_md(data):
    comments = data.get("comments") or []
    tokens = data.get("tokens") or {}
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
        f"- 当前停留在：{data.get('screen', '')} `{data.get('route', '')}`",
        f"- 设备宽度：{data.get('device', '')}px",
        f"- 设计 token：主色 {tokens.get('brand', '')} · 纸色 {tokens.get('paper', '')} · 墨色 {tokens.get('ink', '')} · 卡片 {tokens.get('card', '')}",
        f"- 评论：{len(comments)} 条",
        "",
    ]
    groups = {}
    for comment in comments:
        groups.setdefault(comment.get("screen") or "未命名屏幕", []).append(comment)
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

    def do_POST(self):
        if self.path.split("?")[0] != "/api/handoff":
            self.send_error(404)
            return
        length = int(self.headers.get("Content-Length") or 0)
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

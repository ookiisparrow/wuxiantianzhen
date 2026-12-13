#!/bin/zsh
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  for candidate in "$HOME"/.local/share/pi-node/*/bin/node(NOn); do
    if [ -x "$candidate" ]; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "未找到可执行的 node，请先安装 Node.js 或将其加入 PATH。" >&2
  exit 1
fi

cd "$REPO_DIR"

echo "正在检查无限天真本地总控台 (:3880) 与电脑助手 (:3881)..."
need_boot=0
if ! curl -sf --max-time 2 http://127.0.0.1:3880/ >/dev/null 2>&1; then
  need_boot=1
fi
if ! curl -sf --max-time 2 http://127.0.0.1:3881/health >/dev/null 2>&1; then
  need_boot=1
fi

if [ "$need_boot" -eq 1 ]; then
  echo "检测到后台服务未运行，正在自动拉起..."
  "$NODE_BIN" "$REPO_DIR/scripts/manage-daemons.mjs" restart all || "$NODE_BIN" "$REPO_DIR/scripts/manage-daemons.mjs" install all
else
  echo "后台服务均在线。"
fi

if [ -d "/Applications/ego lite.app" ] && ! pgrep -x "ego lite" >/dev/null 2>&1; then
  echo "正在后台预热抖店专用浏览器 (ego lite)..."
  open -g -a "/Applications/ego lite.app" >/dev/null 2>&1 || true
fi

open "http://127.0.0.1:3880/"
echo "已打开无限天真统一总控台：http://127.0.0.1:3880/"

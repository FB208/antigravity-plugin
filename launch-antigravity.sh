#!/bin/bash
set -euo pipefail

# Antigravity macOS 一键后台启动脚本：
# 兼容 Homebrew / nvm / fnm / Volta 等 Node.js 安装路径，无终端驻留拉起带调试端口的 Antigravity 与插件守护进程

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

find_node() {
  if [ -n "${AGY_NODE_BIN:-}" ] && [ -x "$AGY_NODE_BIN" ]; then
    echo "$AGY_NODE_BIN"
    return 0
  fi

  export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.asdf/shims:$HOME/.nodenv/shims:$HOME/.local/share/fnm/aliases/default/bin:$HOME/.fnm/current/bin:$PATH"
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi

  if [ -d "$HOME/.nvm/versions/node" ]; then
    local nvm_node
    nvm_node="$(ls -1d "$HOME/.nvm/versions/node"/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$nvm_node" ] && [ -x "$nvm_node" ]; then
      echo "$nvm_node"
      return 0
    fi
  fi

  return 1
}

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  if command -v osascript >/dev/null 2>&1; then
    osascript -e 'display alert "未找到 Node.js" message "请先安装 Node.js >= 18（例如 brew install node），再重新启动 Antigravity (Plugin)。"' >/dev/null 2>&1 || true
  fi
  echo "[ERROR] 未找到 Node.js，请先安装 Node.js >= 18。" >&2
  exit 1
fi

nohup "$NODE_BIN" "$SCRIPT_DIR/antigravity-effort-plugin.mjs" --launch >/dev/null 2>&1 &
disown 2>/dev/null || true

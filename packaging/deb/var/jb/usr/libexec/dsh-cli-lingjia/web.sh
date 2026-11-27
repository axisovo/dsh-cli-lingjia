#!/bin/sh
# web.sh — 起 dsh web 服务（launchd 入口）
set -eu

PKG=dsh-cli-lingjia
CONF="/var/jb/etc/${PKG}.conf"
SHARE="/var/jb/usr/share/${PKG}"
# shellcheck disable=SC1090
[ -f "$CONF" ] && . "$CONF"

DSH_ROOT="${DSH_ROOT:-/var/mobile/dsh/dsh-ios}"
DSH_HOME="${DSH_HOME:-$DSH_ROOT/dsh-home}"
DSH_PORT="${DSH_PORT:-3081}"
DSH_NODE_ARGS="${DSH_NODE_ARGS:---jitless}"

if [ -x "$SHARE/runtime/node" ] && [ ! -d "$DSH_ROOT/dsh" ]; then DSH_ROOT="$SHARE/runtime"; fi

NODE="${DSH_NODE:-}"
[ -n "$NODE" ] || NODE="$DSH_ROOT/node"
[ -x "$NODE" ] || NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "找不到 node" >&2; exit 1; }

BIN="$DSH_ROOT/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js"
[ -f "$BIN" ] || { echo "找不到 dsh 主程序：$BIN（检查 $CONF 里的 DSH_ROOT）" >&2; exit 1; }

export HOME="${HOME:-/var/mobile}"
export DSH_HOME
mkdir -p "$DSH_HOME/logs" 2>/dev/null || true

SHIM="$DSH_ROOT/preload"
if [ -f "$SHIM/fetch-https-shim.js" ]; then
  export NODE_OPTIONS="$DSH_NODE_ARGS --import=$SHIM/wasm-polyfill.js --import=$SHIM/fetch-https-shim.js"
else
  export NODE_OPTIONS="$DSH_NODE_ARGS"
fi

echo "[$(date '+%F %T')] start web :$DSH_PORT node=$NODE"
exec "$NODE" "$BIN" web --port "$DSH_PORT" --no-open 2>>"$DSH_HOME/logs/dsh-web-stderr.log"

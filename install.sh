#!/bin/sh
set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
NODE_BIN=""

if command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
else
  case "$(uname -s)" in
    Darwin) EMBEDDED_NODE="${ANTIGRAVITY_USER_DATA_DIR:-$HOME/Library/Application Support/Antigravity}/bin/agy-node" ;;
    *) EMBEDDED_NODE="${ANTIGRAVITY_USER_DATA_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/Antigravity}/bin/agy-node" ;;
  esac
  if [ -x "$EMBEDDED_NODE" ]; then
    NODE_BIN="$EMBEDDED_NODE"
  fi
fi

if [ -z "$NODE_BIN" ]; then
  printf '%s\n' 'Node.js 18.18+ is required. Install Node.js or launch Antigravity first.' >&2
  exit 1
fi

exec "$NODE_BIN" "$SCRIPT_DIR/scripts/install.mjs" "$@"

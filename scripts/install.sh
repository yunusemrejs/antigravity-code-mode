#!/bin/sh
# Antigravity Code Mode — POSIX one-line installer for Antigravity Desktop App/IDE & Antigravity CLI.
# Usage:
#   sh scripts/install.sh [--scope global|workspace] [--mode copy|symlink] [--force] [--dry-run]
#   curl -fsSL https://raw.githubusercontent.com/yunusemrejs/antigravity-code-mode/main/scripts/install.sh | sh

set -eu

PKG_NAME="antigravity-code-mode"
SCRIPT_DIR=""

if [ -n "${0:-}" ] && [ -f "$0" ]; then
  SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
fi

REPO_CANDIDATE=""
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../bin/cli.mjs" ] && [ -f "$SCRIPT_DIR/../plugin.json" ]; then
  REPO_CANDIDATE="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
fi

if ! command -v node >/dev/null 2>&1; then
  echo "antigravity-code-mode: Node.js >= 20 is required but was not found in PATH." >&2
  exit 1
fi

NODE_VER="$(node -v 2>/dev/null | sed 's/^v//')"
NODE_MAJOR="${NODE_VER%%.*}"
if [ -z "$NODE_MAJOR" ] || [ "$NODE_MAJOR" -lt 20 ] 2>/dev/null; then
  echo "antigravity-code-mode: Node.js >= 20 is required (found v${NODE_VER:-unknown})." >&2
  exit 1
fi

if [ -n "$REPO_CANDIDATE" ]; then
  exec node "$REPO_CANDIDATE/bin/cli.mjs" install "$@"
fi

if command -v npx >/dev/null 2>&1; then
  exec npx --yes "${PKG_NAME}@latest" install "$@"
fi

echo "antigravity-code-mode: npx not found. Install via: npm i -g ${PKG_NAME} && acm install" >&2
exit 1

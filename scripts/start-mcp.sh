#!/bin/zsh
# Life memory for other AI apps (Claude Desktop, Claude Code, Cursor...). They start this over stdio.
# Loads hub/.env for MEMORY_TOKEN and PORT; the hub itself must be running (it is, from login).
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
cd "$(dirname "$0")/../hub"
set -a; . ./.env; set +a
exec ./node_modules/.bin/tsx src/mcp/server.ts

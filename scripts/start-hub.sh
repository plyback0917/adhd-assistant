#!/bin/zsh
# Started at login by launchd (com.adhd-assistant.hub). Loads hub/.env and runs the hub.
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
cd "$(dirname "$0")/../hub"
set -a; . ./.env; set +a
exec npx tsx src/server.ts

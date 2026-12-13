#!/bin/zsh
# Opened in Terminal at login, so Screenpipe uses Terminal's Screen Recording permission.
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
pgrep -f "screenpipe record" >/dev/null && { echo "Screenpipe is already running."; exit 0; }
exec screenpipe record --disable-audio --disable-telemetry

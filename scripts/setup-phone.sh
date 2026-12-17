#!/bin/bash
# Lets your iPhone reach the assistant on this Mac, privately, through Tailscale.
# Safe to run again. Needs: Tailscale app installed and signed in on this Mac.
set -euo pipefail
cd "$(dirname "$0")/../hub"

TS=$(command -v tailscale || true)
[ -z "$TS" ] && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] && TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale
if [ -z "$TS" ]; then
  echo "Tailscale isn't installed. Run: brew install --cask tailscale-app, open it and sign in." >&2
  exit 1
fi

STATUS=$("$TS" status --json)
read -r DNS LOGIN STATE < <(node -e '
  const s = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const dns = (s.Self?.DNSName || "").replace(/\.$/, "");
  const login = s.User?.[s.Self?.UserID]?.LoginName || "";
  console.log(dns || "-", login || "-", s.BackendState || "-");' <<<"$STATUS")
if [ "$STATE" != "Running" ] || [ "$DNS" = "-" ]; then
  echo "Tailscale isn't signed in yet (state: $STATE). Open the Tailscale menu and sign in, then run this again." >&2
  exit 1
fi
URL="https://$DNS"
echo "This Mac on Tailscale: $URL ($LOGIN)"

# HTTPS on the tailnet, forwarding to the hub on 127.0.0.1 only.
"$TS" serve --bg 8787

# Settings the hub needs for the phone, added once.
touch .env
setenv() { grep -q "^$1=." .env || { sed -i '' "/^$1=/d" .env; echo "$1=$2" >> .env; echo "  set $1"; }; }
setenv PUBLIC_URL "$URL"
setenv VAPID_SUBJECT "$URL"
[ "$LOGIN" != "-" ] && setenv TAILSCALE_LOGIN "$LOGIN"
if ! grep -q '^VAPID_PRIVATE_KEY=.' .env; then
  npm install --silent >/dev/null
  KEYS=$(node -e 'const k=require("web-push").generateVAPIDKeys(); console.log(k.publicKey+" "+k.privateKey)')
  setenv VAPID_PUBLIC_KEY "${KEYS% *}"
  setenv VAPID_PRIVATE_KEY "${KEYS#* }"
fi
npm install --silent >/dev/null

# Restart the hub so it picks up the settings.
launchctl kickstart -k "gui/$(id -u)/com.adhd-assistant.hub" 2>/dev/null || echo "Restart the hub yourself (launchd agent not found)."
for _ in $(seq 1 20); do curl -fs http://127.0.0.1:8787/health >/dev/null && break; sleep 1; done

echo
echo "Done. On the iPhone (Tailscale on): open $URL/app/ in Safari, Share > Add to Home Screen."
echo "The pairing code is on this Mac at http://127.0.0.1:8787/pair"
open "http://127.0.0.1:8787/pair" 2>/dev/null || true

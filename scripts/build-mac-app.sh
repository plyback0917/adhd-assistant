#!/bin/bash
# Builds ~/Applications/Assistant.app: the menu-bar app as a real app bundle with a fixed identity
# (bundle id com.adhd-assistant.mac, signed with a local certificate made once on this Mac).
# macOS ties permissions like Accessibility to that identity, so rebuilding no longer quietly
# turns them off. Safe to run again after every update.
set -euo pipefail
cd "$(dirname "$0")/../mac"
BUNDLE_ID=com.adhd-assistant.mac
SIGN_NAME="Assistant Local Signing"
APP="$HOME/Applications/Assistant.app"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"

swift build -c release
BIN=$(swift build -c release --show-bin-path)/AssistantMac

mkdir -p "$APP/Contents/MacOS"
cp "$BIN" "$APP/Contents/MacOS/AssistantMac"
cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
  <key>CFBundleName</key><string>Assistant</string>
  <key>CFBundleDisplayName</key><string>Assistant</string>
  <key>CFBundleExecutable</key><string>AssistantMac</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>The assistant listens only when you turn speech on.</string>
</dict></plist>
EOF

# One local signing certificate, made once and kept in the login keychain. Its identity stays the
# same across rebuilds, which is what macOS checks before keeping a permission.
if ! security find-certificate -c "$SIGN_NAME" "$KEYCHAIN" >/dev/null 2>&1; then
  TMP=$(mktemp -d)
  cat > "$TMP/req.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $SIGN_NAME
[ext]
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
basicConstraints = critical, CA:false
EOF
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -config "$TMP/req.cnf" -keyout "$TMP/key.pem" -out "$TMP/cert.pem" 2>/dev/null
  /usr/bin/openssl pkcs12 -export -inkey "$TMP/key.pem" -in "$TMP/cert.pem" -out "$TMP/id.p12" -passout pass:assistant 2>/dev/null
  security import "$TMP/id.p12" -k "$KEYCHAIN" -P assistant -T /usr/bin/codesign >/dev/null
  rm -rf "$TMP"
fi

if ! codesign --force --sign "$SIGN_NAME" --identifier "$BUNDLE_ID" "$APP" 2>/dev/null; then
  echo "Couldn't sign with the local certificate; signing ad hoc (permissions may reset on the next rebuild)." >&2
  codesign --force --sign - --identifier "$BUNDLE_ID" "$APP"
fi
codesign -dr - "$APP" 2>&1 | tail -1
echo "Built $APP"

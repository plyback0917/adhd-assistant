#!/bin/zsh
# Opened in Terminal at login, so Screenpipe uses Terminal's Screen Recording and Microphone permission.
#
# Tuned to stay light on a 16 GB MacBook Air that also runs the local model:
# - screen: adaptive "low_impact" sampling (captures on change, not on a fixed fast timer),
#   OCR at 1280 px, low video quality, no keep-awake;
# - audio: microphone only, voice activity detection skips silence, batch transcription with the
#   quantized Whisper turbo model on the GPU, music filtered out;
# - its own store keeps media 2 days (transcripts and text stay searchable; the hub keeps what matters).
# Flags an older Screenpipe doesn't know are left out automatically.
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
pgrep -f "screenpipe record" >/dev/null && { echo "Screenpipe is already running."; exit 0; }

# Speech-to-text model. whisper-tiny is lighter but misses quiet speech; set SCREENPIPE_STT to change it.
STT="${SCREENPIPE_STT:-whisper-large-v3-turbo-quantized}"
# Set SCREENPIPE_AUDIO=0 to turn the microphone off.
AUDIO="${SCREENPIPE_AUDIO:-1}"

HELP="$(screenpipe record --help 2>&1)"
args=(record --disable-telemetry)
want() { # want <flag> [value]: add the flag only if this Screenpipe has it
  if print -r -- "$HELP" | grep -q -- "$1"; then args+=("$@"); fi
}
want --recording-detail low_impact
want --capture-max-width 1280
want --video-quality low
want --retention-days 2
want --retention-mode media
want --ignore-incognito-windows
want --disable-clipboard-capture
want --disable-keyboard-capture
for w in 1Password Bitwarden "Keychain Access" Passwords; do want --ignored-windows "$w"; done
if [[ "$AUDIO" == "0" ]]; then
  args+=(--disable-audio)
else
  want --audio-transcription-engine "$STT"
  want --transcription-mode batch
  want --filter-music
  # Microphone only: transcribing the Mac's own sound (videos, music, other people on calls) would
  # cost CPU and record other people. SCREENPIPE_MIC picks a device; default is the built-in mic.
  MIC="${SCREENPIPE_MIC:-$(screenpipe audio list 2>/dev/null | sed -E 's/^[[:space:]]*([0-9]+\.?[[:space:]]+)?//' | grep '(input)' | grep -i 'macbook' | head -1)}"
  if [[ -n "$MIC" ]]; then
    want --use-system-default-audio false
    args+=(--audio-device "$MIC")
  fi
fi

echo "screenpipe ${args[*]}"
exec screenpipe "${args[@]}"

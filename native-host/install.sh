#!/usr/bin/env bash
#
# Register the DramaDrill native messaging host so the extension can run the
# yt-dlp/ffmpeg/Whisper audio pipeline. Run once, after loading the unpacked
# extension:
#
#     ./install.sh <EXTENSION_ID>
#
# Find <EXTENSION_ID> on chrome://extensions (Developer mode → under DramaDrill),
# or copy it from the extension's Setup tab. No sudo required — everything is
# written under your user config.
#
set -euo pipefail

HOST_NAME="com.dramadrill.tutor"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_JS="$HERE/host.js"
WRAPPER="$HERE/host.sh"

EXT_ID="${1:-}"
if [ -z "$EXT_ID" ]; then
  read -r -p "Extension ID (from chrome://extensions): " EXT_ID
fi
EXT_ID="$(printf '%s' "$EXT_ID" | tr -d '[:space:]')"
if [ -z "$EXT_ID" ]; then
  echo "✗ No extension ID given." >&2
  exit 1
fi

# ── Node + tools check ────────────────────────────────────────────────────────
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "✗ Node.js not found on PATH. Install Node 18+ and re-run." >&2
  exit 1
fi
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "✗ Node $($NODE_BIN -v) found, but 18+ is required (global fetch/FormData)." >&2
  exit 1
fi

echo "Checking pipeline tools:"
command -v ffmpeg  >/dev/null 2>&1 || echo "  ⚠ ffmpeg not found — transcription needs it.  (apt install ffmpeg  |  brew install ffmpeg)"
command -v ffprobe >/dev/null 2>&1 || echo "  ⚠ ffprobe not found (ships with ffmpeg)."

# ── yt-dlp: install / refresh a recent standalone build we control ────────────
# Distro (apt/Debian/Mint) yt-dlp is frequently a year+ stale and simply cannot
# fetch YouTube any more. Pull the latest official standalone binary into bin/ so
# the helper never depends on whatever the system happens to ship. `<bin> -U`
# self-updates it later.
OS="$(uname -s)"
case "$OS" in
  Linux)  YTDLP_ASSET="yt-dlp_linux" ;;
  Darwin) YTDLP_ASSET="yt-dlp_macos" ;;
  *)      YTDLP_ASSET="" ;;
esac
BIN_DIR="$HERE/bin"
YTDLP_BIN="$BIN_DIR/yt-dlp"
mkdir -p "$BIN_DIR"
if [ -n "$YTDLP_ASSET" ]; then
  echo "Fetching latest yt-dlp ($YTDLP_ASSET)…"
  DL="https://github.com/yt-dlp/yt-dlp/releases/latest/download/$YTDLP_ASSET"
  if curl -fL --retry 3 -o "$YTDLP_BIN.tmp" "$DL" 2>/dev/null && [ -s "$YTDLP_BIN.tmp" ]; then
    chmod +x "$YTDLP_BIN.tmp"
    if "$YTDLP_BIN.tmp" --version >/dev/null 2>&1; then
      mv -f "$YTDLP_BIN.tmp" "$YTDLP_BIN"
      echo "  ✓ yt-dlp $("$YTDLP_BIN" --version)"
    else
      rm -f "$YTDLP_BIN.tmp"; echo "  ⚠ Downloaded yt-dlp wouldn't run — falling back to system yt-dlp."
    fi
  else
    rm -f "$YTDLP_BIN.tmp"; echo "  ⚠ Could not download yt-dlp (offline?) — falling back to system yt-dlp."
  fi
fi
# Decide which yt-dlp the host should pin.
if [ -x "$YTDLP_BIN" ]; then
  PIN_YTDLP="$YTDLP_BIN"
elif command -v yt-dlp >/dev/null 2>&1; then
  PIN_YTDLP="$(command -v yt-dlp)"
  echo "  ⚠ Using system yt-dlp ($("$PIN_YTDLP" --version 2>/dev/null)) — if YouTube fails, update it:"
  echo "     \"$PIN_YTDLP\" -U   ||   pip install -U 'yt-dlp[default]'"
else
  PIN_YTDLP=""
  echo "  ⚠ No yt-dlp available — transcription will fail until one is installed."
fi

# ── Deno: JS runtime that solves YouTube's n-challenge ────────────────────────
# Since late 2025 yt-dlp needs an external JS runtime (Deno ≥2.3, or Node ≥22) to
# get playable YouTube formats. Our helper's own Node may be 18, so we ensure Deno.
# HLS/DASH sites (kisskh etc.) don't need this — YouTube does.
find_deno() {
  command -v deno 2>/dev/null && return 0
  for d in "$HOME/.deno/bin/deno" /opt/homebrew/bin/deno /usr/local/bin/deno; do
    [ -x "$d" ] && { printf '%s\n' "$d"; return 0; }
  done
  return 1
}
DENO_BIN="$(find_deno || true)"
if [ -z "$DENO_BIN" ]; then
  echo "Deno not found — installing it (needed for YouTube)…"
  if curl -fsSL https://deno.land/install.sh | sh >/dev/null 2>&1; then
    [ -x "$HOME/.deno/bin/deno" ] && DENO_BIN="$HOME/.deno/bin/deno"
  fi
fi
if [ -n "$DENO_BIN" ] && [ -x "$DENO_BIN" ]; then
  echo "  ✓ $("$DENO_BIN" --version 2>/dev/null | head -1)"
else
  DENO_BIN=""
  echo "  ⚠ Deno not installed — YouTube won't work until it is (HLS/kisskh still will)."
  echo "     Install from https://deno.land  (or: brew install deno), then re-run this script."
fi
DENO_DIR=""
[ -n "$DENO_BIN" ] && DENO_DIR="$(dirname "$DENO_BIN")"

# ── Wrapper: pin node + yt-dlp + deno paths, robust to Chrome's minimal PATH ──
# Chrome launches this with a bare PATH, so we bake in the absolute paths resolved
# above (and prepend deno's + our bin dir) — otherwise the host would silently
# fall back to a stale /usr/bin yt-dlp or fail to find Deno.
cat > "$WRAPPER" <<EOF
#!/usr/bin/env bash
export DRAMADRILL_YTDLP="$PIN_YTDLP"
export DRAMADRILL_DENO="$DENO_BIN"
export PATH="${DENO_DIR:+$DENO_DIR:}$BIN_DIR:\$PATH"
exec "$NODE_BIN" "$HOST_JS" "\$@"
EOF
chmod +x "$WRAPPER" "$HOST_JS"

# ── Native-messaging manifest, installed into every browser found ─────────────
read -r -d '' MANIFEST <<EOF || true
{
  "name": "$HOST_NAME",
  "description": "DramaDrill audio transcription helper",
  "path": "$WRAPPER",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
EOF

case "$(uname -s)" in
  Linux)
    declare -a DIRS=(
      "$HOME/.config/google-chrome/NativeMessagingHosts"
      "$HOME/.config/chromium/NativeMessagingHosts"
      "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
      "$HOME/.config/microsoft-edge/NativeMessagingHosts"
    ) ;;
  Darwin)
    APP="$HOME/Library/Application Support"
    declare -a DIRS=(
      "$APP/Google/Chrome/NativeMessagingHosts"
      "$APP/Chromium/NativeMessagingHosts"
      "$APP/BraveSoftware/Brave-Browser/NativeMessagingHosts"
      "$APP/Microsoft Edge/NativeMessagingHosts"
    ) ;;
  *)
    echo "✗ This installer supports Linux and macOS only." >&2
    echo "  On Windows, register $HOST_NAME under the registry key" >&2
    echo "  HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\$HOST_NAME pointing at a manifest." >&2
    exit 1 ;;
esac

installed=0
for dir in "${DIRS[@]}"; do
  parent="$(dirname "$dir")"
  if [ -d "$parent" ]; then
    mkdir -p "$dir"
    printf '%s\n' "$MANIFEST" > "$dir/$HOST_NAME.json"
    echo "✓ Installed for $(basename "$(dirname "$dir")")"
    installed=$((installed + 1))
  fi
done

if [ "$installed" -eq 0 ]; then
  echo "⚠ No supported browser config directory found. Is Chrome/Chromium/Brave/Edge installed?" >&2
  echo "  Launch the browser once, then re-run this script." >&2
  exit 1
fi

echo
echo "Done. Reload the extension (chrome://extensions → reload) and click Check on the Setup tab."

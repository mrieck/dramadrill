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

warn_missing() { command -v "$1" >/dev/null 2>&1 || echo "  ⚠ $2 not found — transcription needs it. ($3)"; }
echo "Checking pipeline tools:"
warn_missing ffmpeg  "ffmpeg"  "apt install ffmpeg  |  brew install ffmpeg"
warn_missing ffprobe "ffprobe" "ships with ffmpeg"
if ! command -v yt-dlp >/dev/null 2>&1 && ! python3 -m yt_dlp --version >/dev/null 2>&1; then
  echo "  ⚠ yt-dlp not found — transcription needs it. (pip install -U yt-dlp)"
fi

# ── Wrapper: pins the node binary found now, robust to Chrome's minimal PATH ──
cat > "$WRAPPER" <<EOF
#!/usr/bin/env bash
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

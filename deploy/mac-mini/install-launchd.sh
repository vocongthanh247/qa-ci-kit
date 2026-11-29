#!/usr/bin/env bash
# Cài đặt dịch vụ nền launchd trên Mac Mini cho QA Bug Triage Hub (tự bật khi khởi động & tự restart khi crash).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BRIDGE_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
PLIST_DEST="$HOME/Library/LaunchAgents/com.ots.qa-triage-hub.plist"
TEMPLATE="$SCRIPT_DIR/com.ots.qa-triage-hub.plist.template"

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl unload "$PLIST_DEST" 2>/dev/null || true
  rm -f "$PLIST_DEST"
  echo "Uninstalled com.ots.qa-triage-hub LaunchAgent."
  exit 0
fi

CONFIG_PATH="${1:-$BRIDGE_DIR/examples/plane-automation.example.json}"
PORT="${QA_TRIAGE_PORT:-8090}"
STORE_PATH="${QA_TRIAGE_STORE_PATH:-/Users/Shared/qa-triage/triage-store.json}"
TRIAGE_SECRET="${QA_TRIAGE_SECRET:-}"
NODE_BIN="$(command -v node)"

if [[ ! -f "$BRIDGE_DIR/dist/cli.js" ]]; then
  echo "Building qa-plane-bridge first..."
  (cd "$BRIDGE_DIR" && npm run build)
fi

mkdir -p "$(dirname "$PLIST_DEST")" "$(dirname "$STORE_PATH")" /Users/Shared/qa-triage

python3 - "$TEMPLATE" "$PLIST_DEST" "$NODE_BIN" "$BRIDGE_DIR" "$CONFIG_PATH" "$PORT" "$STORE_PATH" "$TRIAGE_SECRET" <<'PY'
import pathlib, sys
tpl, dest, node_bin, bridge_dir, config_path, port, store_path, secret = sys.argv[1:]
content = pathlib.Path(tpl).read_text(encoding="utf-8")
for k, v in [
    ("__NODE_BIN__", node_bin),
    ("__BRIDGE_DIR__", bridge_dir),
    ("__CONFIG_PATH__", config_path),
    ("__PORT__", port),
    ("__STORE_PATH__", store_path),
    ("__TRIAGE_SECRET__", secret),
]:
    content = content.replace(k, v)
pathlib.Path(dest).write_text(content, encoding="utf-8")
PY

launchctl unload "$PLIST_DEST" 2>/dev/null || true
launchctl load "$PLIST_DEST"
echo "Installed and started com.ots.qa-triage-hub on port $PORT (store: $STORE_PATH)."

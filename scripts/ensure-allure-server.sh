#!/bin/bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
DATA_DIR="${QA_TRIAGE_DATA_DIR:-/Users/Shared/qa-triage}"
mkdir -p "$DATA_DIR/reports"
if curl -sf --max-time 3 http://127.0.0.1:8090/reports/ >/dev/null 2>&1; then
  exit 0
fi
nohup python3 -m http.server 8090 --bind 0.0.0.0 --directory "$DATA_DIR" \
  >>"$DATA_DIR/allure-server.log" 2>&1 </dev/null &

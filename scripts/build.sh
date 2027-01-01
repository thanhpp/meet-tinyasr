#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
BLOOD="${BLOOD:-$(command -v blood || echo "$HOME/.blood/bin/blood")}"

"$BLOOD" check --all-errors
"$BLOOD" test --engine native
"$BLOOD" build meet_tinyasr.bw_call -o extension/meet_tinyasr.wasm \
  --emit cdylib --target wasm32-unknown-unknown --opt z --lto full

if [[ -n "${BLOOD_WEB_DIR:-}" ]]; then
  cp "$BLOOD_WEB_DIR"/js/{blood-boot-prod,blood-host,blood-net}.min.js extension/
fi

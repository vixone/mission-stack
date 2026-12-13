#!/usr/bin/env bash
# Exercise a real install without reading the user's mission store or Pi settings.
set -euo pipefail
cd "$(dirname "$0")/.."
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
unset MX_BIN MEMORY_MODEL_DIR PI_CODING_AGENT_DIR
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
export HOME="$sandbox" MX_DB="$sandbox/mx.db" MX_BACKUP_DIR="$sandbox/backup"
export MX_TARGET_DIR="$sandbox/target" PATH="$sandbox/shims:$PATH"
mkdir -p "$sandbox/shims"
for command in go node; do
  printf '#!/bin/sh\nexit 91\n' > "$sandbox/shims/$command"
  chmod +x "$sandbox/shims/$command"
done
./install.sh
mx="$HOME/.local/bin/mx"
[[ -x "$mx" && ! -e "$HOME/.local/bin/memory-server" ]]
id=$("$mx" create 'Portable install smoke test' --type epic --silent)
"$mx" knowledge init --json >/dev/null
"$mx" knowledge associate --project demo --mission "$id"
"$mx" memory reconcile --no-model --json >/dev/null
status=$("$mx" memory status --verify --json)
grep -q '"contract_version":"memory-v2"' <<< "$status"
grep -q '"verified":true' <<< "$status"
hits=$("$mx" memory lookup --mode archive --project demo --query 'portable install' --no-model --json)
grep -q '"outcome":"ok"' <<< "$hits"
grep -q "\"id\":\"$id\"" <<< "$hits"
[[ ! -e "$HOME/.pi" ]]
printf 'custom\n' > "$HOME/Missions.md"
./install.sh
grep -qx custom "$HOME/Missions.md"
[[ ! -e "$HOME/.pi" ]]

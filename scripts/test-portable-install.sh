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
# Native CI exercises the installer before publication. Only replace transport.
if [[ -n ${MX_TEST_RELEASE_DIR:-} ]]; then
  (cd "$MX_TEST_RELEASE_DIR" && shasum -a 256 mx-*) > "$sandbox/SHA256SUMS"
  cat > "$sandbox/shims/curl" <<'SH'
#!/usr/bin/env bash
set -eu
while [[ $1 != --output ]]; do shift; done
asset=${3##*/}
if [[ $asset == SHA256SUMS ]]; then
  cp "$HOME/SHA256SUMS" "$2"
else
  cp "$MX_TEST_RELEASE_DIR/$asset" "$2"
fi
SH
  chmod +x "$sandbox/shims/curl"
fi
blocked=(go node)
if [[ " $* " != *' --source '* ]]; then blocked+=(cargo rustc cc); fi
for command in "${blocked[@]}"; do
  printf '#!/bin/sh\nexit 91\n' > "$sandbox/shims/$command"
  chmod +x "$sandbox/shims/$command"
done
./install.sh "$@"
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
./install.sh "$@"
grep -qx custom "$HOME/Missions.md"
[[ ! -e "$HOME/.pi" ]]
